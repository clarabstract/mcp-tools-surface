import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSchema, type GraphQLSchema } from 'graphql';
import { createMcpHandler, fromJsonSchema, McpServer, type AuthInfo, type ScopeChallenge } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { MASKED_MESSAGE, outcomeCode, type Caller, type CommandRunner, type Logger } from 'graphql-command-runner';
import { closeConnectionAfterAnswer, logAuthenticateFailure, takeRequestInTurn } from 'graphql-surface';
import type { AuthenticateResult, RequestHeaders, TokenCheck } from 'jwt-tenant-auth';
import { defineTools, inputSchemaFor, TENANT_ARGUMENT, toolError, toolResultOf, type ToolDefinition, type ToolResult } from './tools.ts';

export const MCP_PATH = '/mcp';
export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;

/** What the surface uses of the command runner. */
export type Runner = Pick<CommandRunner, 'schema' | 'operations' | 'execute'>;

export interface McpSurfaceOptions {
  /** The command runner: its schema and operations become the tools, and its `execute` runs every call. */
  runner: Runner;
  /** The one token check. The surface verifies no tokens itself. */
  tokenCheck: Pick<TokenCheck, 'authenticate' | 'authenticateInTenant'>;
  /** The service's name, which its scopes start with: `<name>:read` and `<name>:write`. Also the server's name. */
  serviceName: string;
  /** The absolute URL of the login discovery document (the protected-resource metadata), which every challenge points at. */
  resourceMetadataUrl: string;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  logger?: Logger;
}

export interface McpSurface {
  readonly path: '/mcp';
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

/** What the token check gave for one request: a caller, or (several tenants, none chosen) only the tenants to choose from. */
interface Access {
  readonly caller: Caller | undefined;
  readonly tenants: readonly string[];
  readonly headers: RequestHeaders;
}

type Resolution = { caller: Caller } | { refused: string } | { failed: true };

// The key under which the surface hands one request's Access to its own
// server factory, inside the SDK's pass-through AuthInfo. Only this surface
// ever builds an AuthInfo; nothing a client sends reaches it.
const ACCESS = 'mcp-tools-surface/access';

const CHOOSE_TENANT =
  'The token lists several tenants and marks none as the default; name one in the tenant argument or the Tenant-Id header.';

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? ''),
  warn: (message, details) => console.warn(message, details ?? ''),
};

function neverThrows(logger: Logger): Logger {
  const call = (write: Logger['error'], message: string, details?: Record<string, unknown>) => {
    try {
      write.call(logger, message, details);
    } catch {
      // Nothing better to do with a log line that can't be written.
    }
  };
  return { error: (m, d) => call(logger.error, m, d), warn: (m, d) => call(logger.warn, m, d) };
}

function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: String(error) };
  const out: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  if (error.cause !== undefined) out['cause'] = errorDetails(error.cause);
  return out;
}

/** A Node request's headers as the token check reads them: by name, any case. */
function headersOf(req: IncomingMessage): RequestHeaders {
  return {
    get(name: string) {
      const value = req.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

/** An HTTP quoted-string (RFC 9110), for a challenge parameter. */
function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&').replace(/[^\x20-\x7e]/g, ' ')}"`;
}

const BATCH_REFUSED = 'Batches are not served: send one JSON-RPC message per request.';

/** The caller went away before its body arrived: nothing for the service's log. */
class CallerWentAway extends Error {
  override name = 'CallerWentAway';
}

const EXPECTS_CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;
const REFUSAL_STATUS = { badInput: 400, notAllowed: 403 } as const;

/**
 * The MCP endpoint, for the host's router to send `/mcp` to. Each operation
 * of the runner's schema is one tool. Throws a TypeError naming every problem
 * with the options, including an operation whose arguments can't be described.
 */
export function createMcpSurface(options: McpSurfaceOptions): McpSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  if (!runner || !isSchema(runner.schema) || !Array.isArray(runner.operations) || typeof runner.execute !== 'function') {
    problems.push('runner must be a command runner with a schema, operations and execute');
  }
  const tokenCheck = options?.tokenCheck;
  if (typeof tokenCheck?.authenticate !== 'function' || typeof tokenCheck?.authenticateInTenant !== 'function') {
    problems.push('tokenCheck must have authenticate and authenticateInTenant');
  }
  const serviceName = options?.serviceName;
  if (typeof serviceName !== 'string' || !/^[^\s:]+$/.test(serviceName)) problems.push('serviceName must be a non-empty name with no spaces or colons');
  const resourceMetadataUrl = options?.resourceMetadataUrl;
  if (typeof resourceMetadataUrl !== 'string' || !URL.canParse(resourceMetadataUrl) || !/^https?:$/.test(new URL(resourceMetadataUrl).protocol)) {
    problems.push('resourceMetadataUrl must be an absolute http or https URL');
  }
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!Number.isSafeInteger(limit) || limit < 1) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  if (problems.length) throw new TypeError(`The MCP surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const logger = neverThrows(options.logger ?? consoleLogger);
  const schema: GraphQLSchema = runner.schema;
  const tools = defineTools(schema, runner.operations, serviceName);
  const scopes = [`${serviceName}:read`, `${serviceName}:write`];
  const instructions = schema.description ?? undefined;
  const loginChallenge = `Bearer resource_metadata=${quoted(resourceMetadataUrl)}, scope=${quoted(scopes.join(' '))}`;

  /** The caller a tool call runs as: in the tenant its tenant argument names, else the one the token check chose. */
  async function resolveCaller(access: Access, tenant: unknown): Promise<Resolution> {
    if (tenant === undefined) return access.caller ? { caller: access.caller } : { refused: CHOOSE_TENANT };
    if (typeof tenant !== 'string') return { refused: `The ${TENANT_ARGUMENT} argument must be one of your tenants.` };
    let result: AuthenticateResult;
    try {
      result = await tokenCheck.authenticateInTenant(access.headers, tenant);
    } catch (error) {
      logAuthenticateFailure(logger, error, { path: MCP_PATH });
      return { failed: true };
    }
    if (result?.ok === true) return { caller: result.caller };
    if (result?.ok === false && typeof result.message === 'string') return { refused: result.message };
    logger.error('authenticateInTenant returned something that is neither a caller nor a refusal');
    return { failed: true };
  }

  /** One request's server: every tool, with the tenant argument when the caller has several tenants. */
  function serverFor(authInfo: AuthInfo | undefined): McpServer {
    const access = authInfo?.extra?.[ACCESS] as Access | undefined;
    if (!access) throw new Error('the MCP surface built a server for a request it did not check');
    const server = new McpServer({ name: serviceName, version: '1' }, { capabilities: { tools: { listChanged: false } }, ...(instructions ? { instructions } : {}) });
    // One resolution per tenant argument for this request, shared by the scope challenge and the call.
    const resolved = new Map<unknown, Promise<Resolution>>();
    const resolve = (tenant: unknown) => {
      let pending = resolved.get(tenant);
      if (!pending) resolved.set(tenant, (pending = resolveCaller(access, tenant)));
      return pending;
    };
    const multiTenant = access.tenants.length > 1;
    for (const tool of tools) {
      server.registerTool(
        tool.operation.name,
        {
          ...(tool.operation.description ? { description: tool.operation.description } : {}),
          inputSchema: fromJsonSchema<Record<string, unknown>>(inputSchemaFor(tool, access.tenants) as never),
          annotations: tool.annotations,
          scopeChallenge: async ({ request }) => scopeChallenge(tool, await resolve(multiTenant ? argumentsOf(request.params)[TENANT_ARGUMENT] : undefined)),
        },
        async (args) => {
          try {
            const { [TENANT_ARGUMENT]: tenant, ...variables } = (args ?? {}) as Record<string, unknown>;
            return await callTool(tool, await resolve(multiTenant ? tenant : undefined), multiTenant ? variables : { ...(args as object) });
          } catch (error) {
            logger.error('a tool call failed outside the runner', { tool: tool.operation.name, error: errorDetails(error) });
            return toolError(MASKED_MESSAGE);
          }
        },
      );
    }
    return server;
  }

  async function callTool(tool: ToolDefinition, resolution: Resolution, variables: Record<string, unknown>): Promise<ToolResult> {
    if ('failed' in resolution) return toolError(MASKED_MESSAGE);
    if ('refused' in resolution) return toolError(resolution.refused);
    const result = await runner.execute({
      document: tool.operation.responseDocument,
      variables,
      operationName: tool.operation.name,
      caller: resolution.caller,
    });
    return toolResultOf(schema, tool.operation, result);
  }

  // The SDK's own body bound stays at its default: the Node adapter below has
  // already read the body under `limit` by the time this handler sees it.
  const handler = createMcpHandler(({ authInfo }) => serverFor(authInfo), {
    // No subscriptions/listen streams: the service keeps nothing open between requests.
    maxSubscriptions: 0,
    onerror: (error) => logger.warn('the MCP server refused or failed a request', { error: errorDetails(error) }),
  });
  const serveNode = toNodeHandler(
    {
      // One JSON-RPC message per request: a batch (a JSON array, which the SDK's
      // 2025-era fallback would run all at once) is refused before anything runs.
      async fetch(request, requestOptions) {
        if (request.method === 'POST' && /^\s*\[/.test(await request.clone().text())) {
          return Response.json(jsonRpcError('badInput', BATCH_REFUSED), { status: 400 });
        }
        return handler.fetch(request, requestOptions);
      },
    },
    {
      // Cuts off a body with no stated length at the limit, and answers 413 with Connection: close.
      maxRequestBodySize: limit,
      onerror: (error) => {
        if (error instanceof CallerWentAway) return; // not a fault of the service
        logger.error('the MCP handler failed', { error: errorDetails(error) });
      },
    },
  );

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';
    const query = url.indexOf('?');
    if ((query === -1 ? url : url.slice(0, query)) !== MCP_PATH) {
      answerAndClose(req, res, 404, null);
      return;
    }
    const headers = headersOf(req);
    let result: AuthenticateResult;
    try {
      result = await tokenCheck.authenticate(headers);
    } catch (error) {
      logAuthenticateFailure(logger, error, { method: req.method, path: MCP_PATH });
      answerAndClose(req, res, 500, jsonRpcError('internal', MASKED_MESSAGE));
      return;
    }
    let access: Access;
    if (result?.ok === true && result.caller && Array.isArray(result.tenants)) {
      access = { caller: result.caller, tenants: result.tenants, headers };
    } else if (result?.ok === false && result.outcome === 'badInput' && Array.isArray(result.tenants)) {
      // Several tenants and none chosen: a tool call's tenant argument can still choose one.
      access = { caller: undefined, tenants: result.tenants, headers };
    } else if (result?.ok === false && result.outcome === 'unauthenticated' && typeof result.message === 'string') {
      const challenge =
        req.headers.authorization === undefined
          ? loginChallenge
          : `Bearer error="invalid_token", error_description=${quoted(result.message)}, resource_metadata=${quoted(resourceMetadataUrl)}, scope=${quoted(scopes.join(' '))}`;
      answerAndClose(req, res, 401, { error: 'invalid_token', error_description: result.message }, { 'www-authenticate': challenge });
      return;
    } else if (result?.ok === false && (result.outcome === 'badInput' || result.outcome === 'notAllowed') && typeof result.message === 'string') {
      answerAndClose(req, res, REFUSAL_STATUS[result.outcome], jsonRpcError(result.outcome, result.message));
      return;
    } else {
      logger.error('authenticate returned something that is neither a caller nor a refusal');
      answerAndClose(req, res, 500, jsonRpcError('internal', MASKED_MESSAGE));
      return;
    }

    // A stated length over the limit is refused here, not by the adapter: before
    // any 100 Continue, and with the connection closed after the answer.
    const length = req.headers['content-length'];
    if (length !== undefined && Number(length) > limit) {
      answerAndClose(req, res, 413, jsonRpcError('badInput', `The request body must not exceed ${limit} bytes.`));
      return;
    }
    // Every check the headers allow has passed: a caller that asked before sending its body may send it now.
    if (req.httpVersion === '1.1' && EXPECTS_CONTINUE.test(req.headers.expect ?? '') && !res.headersSent) res.writeContinue();

    const authInfo: AuthInfo = {
      token: '',
      clientId: access.caller?.userId ?? '',
      scopes: [...(access.caller?.scopes ?? [])],
      resourceMetadataUrl,
      extra: { [ACCESS]: access },
    };
    await serveNode(asAdapterRequest(req, res, authInfo), res);
  }

  return {
    path: MCP_PATH,
    handle(req, res) {
      return takeRequestInTurn(req, res, () => serve(req, res));
    },
  };
}

/** No challenge for a call that can't run anyway (its tool error says why); else the call's scope if the token lacks it. */
function scopeChallenge(tool: ToolDefinition, resolution: Resolution): ScopeChallenge | undefined {
  if (!('caller' in resolution) || resolution.caller.scopes.includes(tool.scope)) return undefined;
  return { scopes: [tool.scope], errorDescription: `This tool needs the ${tool.scope} scope.` };
}

function argumentsOf(params: unknown): Record<string, unknown> {
  const args = (params as { arguments?: unknown } | undefined)?.arguments;
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

function jsonRpcError(outcome: 'badInput' | 'notAllowed' | 'internal', message: string) {
  return { jsonrpc: '2.0', id: null, error: { code: outcomeCode(outcome, 'jsonrpc'), message } };
}

/** Writes a short JSON answer, then destroys the connection once it is written: nothing more is read from it. */
function answerAndClose(req: IncomingMessage, res: ServerResponse, status: number, body: object | null, headers: Record<string, string> = {}): void {
  closeConnectionAfterAnswer(req, res);
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  const text = body === null ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...(body === null ? {} : { 'content-type': 'application/json' }),
    ...headers,
    'content-length': String(Buffer.byteLength(text)),
    connection: 'close',
  });
  res.end(req.method === 'HEAD' ? undefined : text);
}

/**
 * The request as the SDK's Node adapter reads it: the caller's AuthInfo, a
 * fixed Host (the adapter builds a URL from it, and a malformed one would
 * throw; the service's public address comes from its settings), and a body.
 * The adapter stops reading a body early only when it passes the limit: the
 * request stream is not destroyed under it, so its 413 can still be sent, and
 * the connection is closed after that answer. A body that breaks off because
 * the caller went away is reported as CallerWentAway.
 */
function asAdapterRequest(req: IncomingMessage, res: ServerResponse, auth: AuthInfo) {
  return {
    method: req.method,
    url: req.url,
    headers: { ...req.headers, host: 'localhost' },
    auth,
    async *[Symbol.asyncIterator]() {
      let complete = false;
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) yield chunk;
        complete = true;
      } catch (error) {
        throw new CallerWentAway('the caller went away before sending its whole body', { cause: error });
      } finally {
        if (!complete) closeConnectionAfterAnswer(req, res);
      }
    },
  };
}
