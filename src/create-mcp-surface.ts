import type { ServerResponse } from 'node:http';
import { isSchema } from 'graphql';
import { createMcpHandler, ProtocolError, ProtocolErrorCode, Server, type CallToolResult } from '@modelcontextprotocol/server';
import { OUTCOME_CODES, type Caller } from 'graphql-command-runner';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, answerAndClose, isBodySizeLimit, type NodeRequest, type NodeResponse } from 'node-http-refusal';
import { admit, sentToken } from './admission.ts';
import { UNEXPECTED, failureAnswer, isMetadataUrl, refusalAnswer, rpcError, scopeChallenge, type Answer } from './answers.ts';
import { inTenant, isAccess, isRefusal, lowerAscii, type Access } from './decision.ts';
import { idOf, readMessage, refusedByHead } from './request-checks.ts';
import { SKILLS_CAPABILITIES, serveSkills, skillsMadeFor } from './skills.ts';
import { TENANT_ARGUMENT, tenantArgument } from './tenant-argument.ts';
import { chatRolesOf, defineTools, listed, toolError, toolResultOf, type ToolDefinition } from './tools.ts';
import type { McpHostDecision, McpSurface, McpSurfaceOptions } from './types.ts';

const TENANT_NOT_TEXT = `The ${TENANT_ARGUMENT} argument must be a tenant's ID, as a string.`;
const NAME_A_TENANT = `No tenant is chosen yet: name the one to run in, by its ID, in the ${TENANT_ARGUMENT} argument.`;

/** What one request's handlers leave for the code that writes its answer. */
interface Exchange {
  /** The answer to the whole request, in place of what the SDK makes of it. */
  instead?: Answer;
  /** Set when `instead` refuses the token itself, which also ends the connection. */
  closes?: boolean;
  /** What was thrown, for `handle` to reject with. In an object, since anything can be thrown. */
  failure?: { readonly error: unknown };
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Whether `value` has what is used of a runner. */
function isRunner(value: unknown): value is McpSurfaceOptions['runner'] {
  const runner = value as Partial<McpSurfaceOptions['runner']> | null | undefined;
  const { service } = runner ?? {};
  return (
    typeof runner?.execute === 'function' &&
    typeof runner.countedRoles === 'function' &&
    isText(service?.name) &&
    typeof (service.description ?? '') === 'string' &&
    isSchema(service.schema) &&
    Array.isArray(service.operations) &&
    Array.isArray(service.roles) &&
    // Each goes into a challenge as it is, so it is what OAuth lets a scope be.
    [service.scopes?.read, service.scopes?.write, service.scopes?.admin].every((scope) => isText(scope) && /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))
  );
}

/**
 * Sets up the MCP endpoint of one service. It works out once, from
 * the schema alone, which operations are tools: those that allow
 * `CHAT` or a role the schema marks for chat. A service with none is
 * set up all the same and lists no tools. It opens nothing and
 * fetches nothing. The host doesn't call it for a service whose MCP
 * is off.
 *
 * @throws {TypeError} One of these holds. The message names every
 *   one that does, each on a line of its own:
 *
 *   - An option isn't as `McpSurfaceOptions` says. For `skills` that
 *     is anything `readSkills` didn't give, or gave for another
 *     `adminScope` than the service's.
 *   - The arguments of an operation that is a tool can't be written
 *     out in full, such as an input type that contains itself.
 *   - The service's description, or the name, description or input
 *     schema of a tool (the descriptions of its arguments, input
 *     fields and enum values included), contains the name of the
 *     service's admin scope, compared without regard to the case of
 *     the letters a to z. A chat client would read it there and could
 *     ask for it.
 *
 * `McpSurface` says what is served.
 */
export function createMcpSurface(options: McpSurfaceOptions): McpSurface {
  const { runner, resourceMetadataUrl, maxRequestBodySize: limit = DEFAULT_MAX_REQUEST_BODY_SIZE } = options ?? {};
  const problems: string[] = [];
  if (!isMetadataUrl(resourceMetadataUrl)) problems.push('resourceMetadataUrl must be an absolute http or https URL');
  if (!isBodySizeLimit(limit)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  if (!isRunner(runner)) throw notStarted([...problems, 'runner must be a command runner, with its service, countedRoles and execute']);

  const { service } = runner;
  const adminScope = lowerAscii(service.scopes.admin);
  const namesAdminScope = (text: string) => lowerAscii(text).includes(adminScope);
  if (namesAdminScope(service.description ?? '')) problems.push("the service's description names its admin scope, which a chat client would read there");
  const skills = options.skills === undefined ? undefined : skillsMadeFor(options.skills, service.scopes.admin);
  if (typeof skills === 'string') problems.push(skills);
  const chatRoles = chatRolesOf(service);
  const tools = defineTools(service, chatRoles, namesAdminScope, problems);
  // Every scope a challenge may name. Nothing else goes into that header.
  const callScopes: readonly string[] = [service.scopes.read, service.scopes.write];
  for (const { operation } of tools) {
    if (!callScopes.includes(operation.scope)) problems.push(`${operation.name} needs a scope that is neither the service's read nor its write scope`);
  }
  if (problems.length) throw notStarted(problems);

  /** The skills to serve. None is the same as an empty list. */
  const served = typeof skills === 'object' && skills.entries.length > 0 ? skills : undefined;
  const toolsByName = new Map(tools.map((tool) => [tool.operation.name, tool]));
  const ownOrigin = new URL(resourceMetadataUrl).origin;

  /** The caller in `tenant`, or the message it is refused with. When the token itself no longer holds, `exchange` gets the answer to the whole request. */
  async function callerIn(tenant: string, access: Access, exchange: Exchange, req: NodeRequest): Promise<Caller | string> {
    const result = await inTenant(access, tenant);
    if (result.ok) return result.caller;
    if (result.outcome === 'badInput' || result.outcome === 'notAllowed') return result.message;
    exchange.instead = refusalAnswer(result, resourceMetadataUrl, sentToken(req));
    exchange.closes = true;
    return UNEXPECTED;
  }

  /** The tools some role shows this caller, in at least one of their tenants. */
  async function toolsFor(access: Access, exchange: Exchange, req: NodeRequest) {
    const chosen = access.ok ? access.caller : undefined;
    const callers = chosen ? [chosen] : [];
    for (const tenant of access.tenants) {
      if (chosen && lowerAscii(tenant) === lowerAscii(chosen.tenantId)) continue;
      const caller = await callerIn(tenant, access, exchange, req);
      if (exchange.instead) return [];
      if (typeof caller !== 'string') callers.push(caller);
    }
    const shownBy = new Set(callers.flatMap((caller) => runner.countedRoles(caller)).filter((role) => chatRoles.has(role)));
    const argument = tenantArgument(access);
    return tools.filter(({ operation }) => operation.roles.some((role) => shownBy.has(role))).map((tool) => listed(tool, argument));
  }

  async function callTool({ operation, misfit }: ToolDefinition, given: Record<string, unknown>, access: Access, exchange: Exchange, req: NodeRequest): Promise<CallToolResult> {
    const { [TENANT_ARGUMENT]: tenant, ...variables } = given;
    const challenge = (scope: string) => {
      exchange.instead = scopeChallenge(scope, resourceMetadataUrl);
      return toolError(UNEXPECTED);
    };

    let caller: Caller;
    if (Object.hasOwn(given, TENANT_ARGUMENT)) {
      if (typeof tenant !== 'string') return toolError(TENANT_NOT_TEXT);
      const found = await callerIn(tenant, access, exchange, req);
      if (typeof found === 'string') return toolError(found);
      caller = found;
    } else {
      if (!access.ok) return toolError(NAME_A_TENANT);
      caller = access.caller;
    }
    if (!caller.scopes.includes(operation.scope)) return challenge(operation.scope);
    const wrong = await misfit(variables);
    if (wrong !== undefined) return toolError(`The arguments don't fit the tool's input schema: ${wrong}`);

    const result = await runner.execute({ document: operation.responseDocument, variables, operationName: operation.name, caller });
    if (result.outcome !== 'missingScope') return toolResultOf(result);
    if (!callScopes.includes(result.scope)) throw new Error("execute asked for a scope that is neither the service's read nor its write scope");
    return challenge(result.scope);
  }

  /** The MCP server for one request: everything about its caller is in its arguments, so nothing can reach another's. */
  function serverFor(message: unknown, access: Access, exchange: Exchange, req: NodeRequest): Server {
    const uncached = { ttlMs: 0, cacheScope: 'private' } as const;
    // The SDK's McpServer registers tools for every caller alike, checks arguments before scopes and looks a name up in a plain object. This doesn't.
    const server = new Server(
      { name: service.name, version: '1' },
      {
        capabilities: { tools: {}, ...(served ? SKILLS_CAPABILITIES : {}) },
        ...(service.description ? { instructions: service.description } : {}),
        cacheHints: { 'tools/list': uncached, 'server/discover': uncached },
      },
    );
    if (served) serveSkills(server, served);
    server.setRequestHandler('tools/list', async () => {
      try {
        return { tools: await toolsFor(access, exchange, req) };
      } catch (error) {
        exchange.instead = failureAnswer(idOf(message));
        exchange.failure = { error };
        return { tools: [] };
      }
    });
    server.setRequestHandler('tools/call', async ({ params }) => {
      const tool = toolsByName.get(params.name);
      if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'There is no tool with that name.');
      try {
        // From the body itself: the SDK's copy of the arguments leaves out one named `__proto__`, which would then never be refused.
        const given = (message as { params: { arguments?: Record<string, unknown> } }).params.arguments ?? {};
        return await callTool(tool, given, access, exchange, req);
      } catch (error) {
        exchange.failure = { error };
        return toolError(UNEXPECTED);
      }
    });
    return server;
  }

  /**
   * What the SDK answers. It writes older revisions' answers as an event
   * stream, which is over once its one event is out, so it is read whole and
   * sent with headers of our own.
   */
  async function answerFromSdk(message: unknown, access: Access, exchange: Exchange, req: NodeRequest): Promise<Answer> {
    let reported: unknown = new Error('the MCP server failed');
    const handler = createMcpHandler(() => serverFor(message, access, exchange, req), {
      // No subscriptions/listen streams and no keep-alive comments: nothing is held open.
      maxSubscriptions: 0,
      keepAliveMs: 0,
      // It reports refusals here too. Only what it then answers with a 500 is a failure.
      onerror: (error) => (reported = error),
    });
    const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' });
    for (const name of ['mcp-protocol-version', 'mcp-method', 'mcp-name']) {
      const value = req.headers[name];
      if (value !== undefined) headers.set(name, String(value));
    }
    const response = await handler.fetch(new Request(`${ownOrigin}/mcp`, { method: 'POST', headers }), { parsedBody: message });
    const text = await response.text();
    if (exchange.instead) return exchange.instead;
    if (response.status >= 500) throw reported;
    const contentType = response.headers.get('content-type');
    return {
      status: response.status,
      headers: { ...(contentType ? { 'content-type': contentType } : {}), 'cache-control': 'no-store' },
      // Only an error is reworded, and reading through a skill's large file for nothing would hold up every other call.
      body: text.includes('"error":') && namesAdminScope(text) ? withoutEcho(text) : text,
    };
  }

  /** `text` with the SDK's own error, if it has one, in our words: the SDK repeats what a client sent, and nothing written here may name the admin scope. */
  function withoutEcho(text: string): string {
    return text.replace(/^(data: |)(\{.*\})$/m, (line, prefix: string, json: string) => {
      const { id, error } = JSON.parse(json) as { id?: string | number | null; error?: { code: number } };
      return error && namesAdminScope(JSON.stringify(error)) ? prefix + rpcError(400, error.code, 'The request was refused.', id ?? null).body : line;
    });
  }

  return {
    async handle(req, res, decision) {
      const body = await admit(req, res, {
        check() {
          if (isRefusal(decision)) return refusalAnswer(decision, resourceMetadataUrl, sentToken(req));
          if (!isAccess(decision)) throw new TypeError("handle must be given what the host's token check found for the request");
          return refusedByHead(req, ownOrigin);
        },
        maxBodySize: limit,
        tooLarge: () => rpcError(413, OUTCOME_CODES.badInput.jsonrpc, `The request body must not be over ${limit} bytes.`),
        failure: failureAnswer(),
      });
      // Refused, or its client has gone.
      if (!Buffer.isBuffer(body)) return;

      const read = readMessage(req, body);
      if ('refused' in read) return write(res, read.refused);
      const exchange: Exchange = {};
      let answer: Answer;
      try {
        answer = await answerFromSdk(read.message, decision as Access, exchange, req);
      } catch (error) {
        exchange.failure ??= { error };
        answer = failureAnswer(idOf(read.message));
      }
      if (exchange.closes) answerAndClose(req, res, answer.status, answer.headers, answer.body);
      else write(res, answer);
      if (exchange.failure) throw exchange.failure.error;
    },
  };
}

function notStarted(problems: readonly string[]): TypeError {
  return new TypeError(`The MCP surface can't start:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
}

/** Writes an answer to a request whose body has been read, so the connection can go on. */
function write(given: NodeResponse, { status, headers, body }: Answer): void {
  // HTTP/2's response has the same methods, with types TypeScript can't join.
  const res = given as ServerResponse;
  // The client has gone, or something else has begun to answer.
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  res.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
