import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSchema } from 'graphql';
import { createMcpHandler, McpServer, type AuthInfo, type ScopeChallenge } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { OUTCOME_CODES, type Caller, type CommandRunner } from 'graphql-command-runner';
import { callerOrRefusal, type FailureLogger, type RequestHeaders, type TokenCheck } from 'jwt-tenant-auth';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, admitRequest, closeConnectionAfterAnswer, headersOf, isBodySizeLimit, type Refusal } from 'node-http-refusal';
import { defineTools, inputSchemaFor, takesTenant, TENANT_ARGUMENT, toolError, toolResultOf, type ToolDefinition, type ToolResult } from './tools.ts';

export const MCP_PATH = '/mcp';

/** What the surface uses of the command runner. */
export type Runner = Pick<CommandRunner, 'service' | 'execute'>;

/** Where the surface logs. A logger that throws is ignored. */
export type Logger = FailureLogger;

export interface McpSurfaceOptions {
  /**
   * The command runner. Its service's operations become the tools, its
   * description the server's instructions, its name the server's name and its
   * scopes the ones every challenge names; its `execute` runs every call.
   */
  runner: Runner;
  /** The one token check. The surface verifies no tokens itself. */
  tokenCheck: Pick<TokenCheck, 'authenticate' | 'authenticateInTenant'>;
  /**
   * The absolute URL of the login discovery document (the protected-resource
   * metadata), which every challenge points at. It is on the service's public
   * origin, and a request whose `Origin` header names any other is refused.
   */
  resourceMetadataUrl: string;
  /** The largest request body accepted, in bytes. 1 MiB by default. */
  maxRequestBodySize?: number;
  /** Console by default. */
  logger?: Logger;
}

export interface McpSurface {
  readonly path: '/mcp';
  /** The request listener for `path`, for both `request` and `checkContinue`. It serves any request it is given: mount it at `path` exactly. */
  handle(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

/**
 * What the token check gave for one request: a caller, or (the token names no
 * default among several tenants, and the request names none) no caller yet.
 * `tenants` is only for describing the tenant argument, never for choosing.
 */
interface Access {
  readonly caller: Caller | undefined;
  readonly tenants: readonly string[];
  readonly headers: RequestHeaders;
  /**
   * Set when the token check, run again for the tenant a tool call names,
   * can't vouch for the token itself: the answer to send in place of the
   * SDK's. The SDK asks for a scope challenge before it answers a call, so
   * this is always set in time.
   */
  instead?: Refusal;
}

type Resolution = { caller: Caller } | { refused: string };

// The key under which the surface hands one request's Access to its own
// server factory, inside the SDK's pass-through AuthInfo. Only this surface
// ever builds an AuthInfo; nothing a client sends reaches it.
const ACCESS = 'mcp-tools-surface/access';

/** What a caller sees for any failure: the cause goes only to the log. */
const MASKED_MESSAGE = 'Unexpected error.';

const NAME_A_TENANT = `Your token marks no default tenant: name one of your tenants in the ${TENANT_ARGUMENT} argument or the Tenant-Id header.`;
const TENANT_NOT_TEXT = `The ${TENANT_ARGUMENT} argument must be a tenant ID, as text.`;
const ONE_TENANT = `This tool takes no ${TENANT_ARGUMENT} argument for you: you have one tenant, and calls run in it.`;
const BATCH_REFUSED = 'Batches are not served: send one JSON-RPC message per request.';
const NOT_JSON = 'The request body must be JSON, sent as application/json.';
const COMPRESSED = 'Compressed request bodies are not served: send the body with no Content-Encoding, and no Transfer-Encoding but chunked.';
const NO_VALID_TOKEN = 'The request has no valid bearer token.';
/** The largest body, in bytes, of a refusal to a request without a valid token. */
const MAX_UNAUTHENTICATED_BODY_SIZE = 1024;
const ORIGIN_REFUSED = "Requests from other origins than the service's own are not served.";

/** An HTTP quoted-string (RFC 9110), for a challenge parameter. */
function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&').replace(/[^\x20-\x7e]/g, ' ')}"`;
}

/** The caller went away before its body arrived: nothing for the service's log. */
class CallerWentAway extends Error {
  override name = 'CallerWentAway';
}

const consoleLogger: Logger = {
  error: (message, details) => console.error(message, details ?? {}),
  warn: (message, details) => console.warn(message, details ?? {}),
};

function neverThrowing(logger: Logger): Logger {
  return {
    error(message, details) {
      try {
        logger.error(message, details);
      } catch {
        // A logger that fails must not fail the request.
      }
    },
    warn(message, details) {
      try {
        logger.warn(message, details);
      } catch {
        // As above.
      }
    },
  };
}

/** An error for the log: its class, code and message, and the frames of its stack. */
function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const code = (error as { code?: unknown }).code;
  return {
    type: error.name,
    ...(typeof code === 'string' ? { code } : {}),
    message: error.message,
    stack: (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line)).map((line) => line.trim()),
  };
}

/**
 * The MCP endpoint, for the host's router to send `/mcp` to. Each operation
 * of the runner's service is one tool. Throws a TypeError naming every problem
 * with the options, including an operation whose arguments can't be described.
 */
export function createMcpSurface(options: McpSurfaceOptions): McpSurface {
  const problems: string[] = [];
  const runner = options?.runner;
  const service = runner?.service;
  if (
    !service ||
    !isSchema(service.schema) ||
    !Array.isArray(service.operations) ||
    typeof service.name !== 'string' ||
    typeof service.scopes?.read !== 'string' ||
    typeof service.scopes?.write !== 'string' ||
    typeof runner.execute !== 'function'
  ) {
    problems.push('runner must be a command runner with a service and execute');
  }
  const tokenCheck = options?.tokenCheck;
  if (typeof tokenCheck?.authenticate !== 'function' || typeof tokenCheck?.authenticateInTenant !== 'function') {
    problems.push('tokenCheck must have authenticate and authenticateInTenant');
  }
  const resourceMetadataUrl = options?.resourceMetadataUrl;
  if (typeof resourceMetadataUrl !== 'string' || !URL.canParse(resourceMetadataUrl) || !/^https?:$/.test(new URL(resourceMetadataUrl).protocol)) {
    problems.push('resourceMetadataUrl must be an absolute http or https URL');
  }
  const limit = options?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
  if (!isBodySizeLimit(limit)) problems.push('maxRequestBodySize must be a whole number of bytes, at least 1');
  if (problems.length) throw new TypeError(`The MCP surface can't start:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const logger = neverThrowing(options.logger ?? consoleLogger);
  const tools = defineTools(service.schema, service.operations);
  const scopes = [service.scopes.read, service.scopes.write];
  const instructions = service.description ?? undefined;
  const publicOrigin = new URL(resourceMetadataUrl).origin;
  const loginChallenge = `Bearer resource_metadata=${quoted(resourceMetadataUrl)}, scope=${quoted(scopes.join(' '))}`;

  /**
   * The caller a tool call runs as. A tenant the call names always goes
   * through the token check again, on the same request's headers, and its
   * refusal is the answer; with none named, the caller the token check gave
   * for the request, if it gave one.
   */
  async function resolveCaller(access: Access, tenant: unknown): Promise<Resolution> {
    if (tenant === undefined) return access.caller ? { caller: access.caller } : { refused: NAME_A_TENANT };
    if (typeof tenant !== 'string') return { refused: TENANT_NOT_TEXT };
    const result = await callerOrRefusal(() => tokenCheck.authenticateInTenant(access.headers, tenant), logger, { path: MCP_PATH });
    if (result.ok) return { caller: result.caller };
    if (result.outcome === 'internal') {
      access.instead = refusal(500, jsonRpcError('internal', MASKED_MESSAGE));
      return { refused: MASKED_MESSAGE };
    }
    // It was valid when the request came in, so it has just expired or its key was withdrawn.
    if (result.outcome === 'unauthenticated') access.instead = notLoggedIn(result.message, true);
    return { refused: result.message };
  }

  /** The 401 with the login challenge. `sent` says whether the request carried any credentials. */
  function notLoggedIn(reason: string, sent: boolean): Refusal {
    // The token check's wording may change, so its length isn't relied on.
    const body = (description: string) => ({ error: 'invalid_token', error_description: description });
    const message = Buffer.byteLength(JSON.stringify(body(reason))) <= MAX_UNAUTHENTICATED_BODY_SIZE ? reason : NO_VALID_TOKEN;
    const challenge = sent
      ? `Bearer error="invalid_token", error_description=${quoted(message)}, resource_metadata=${quoted(resourceMetadataUrl)}, scope=${quoted(scopes.join(' '))}`
      : loginChallenge;
    return refusal(401, body(message), { 'www-authenticate': challenge });
  }

  /** One request's server: every tool, each with the tenant argument if the caller has tenants to choose from. */
  function serverFor(authInfo: AuthInfo | undefined): McpServer {
    const access = authInfo?.extra?.[ACCESS] as Access | undefined;
    if (!access) throw new Error('the MCP surface built a server for a request it did not check');
    const server = new McpServer(
      { name: service.name, version: '1' },
      {
        capabilities: { tools: { listChanged: false } },
        ...(instructions ? { instructions } : {}),
        // A tool list can hold the caller's tenants: no shared cache may keep it.
        cacheHints: { 'tools/list': { ttlMs: 0, cacheScope: 'private' }, 'server/discover': { ttlMs: 0, cacheScope: 'private' } },
      },
    );
    // One resolution per tenant argument for this request, shared by the scope challenge and the call.
    const resolved = new Map<unknown, Promise<Resolution>>();
    const resolve = (tenant: unknown) => {
      let pending = resolved.get(tenant);
      if (!pending) resolved.set(tenant, (pending = resolveCaller(access, tenant)));
      return pending;
    };
    for (const tool of tools) {
      server.registerTool(
        tool.operation.name,
        {
          ...(tool.operation.description ? { description: tool.operation.description } : {}),
          inputSchema: inputSchemaFor(tool, access.tenants, access.caller !== undefined),
          annotations: tool.annotations,
          // The SDK asks this before it checks the arguments, so a tenant the schema doesn't offer is resolved here too.
          scopeChallenge: async ({ request }) => scopeChallenge(tool, await resolve(argumentsOf(request.params)[TENANT_ARGUMENT])),
        },
        async (args) => {
          try {
            const { [TENANT_ARGUMENT]: tenant, ...variables } = args;
            const resolution = await resolve(tenant);
            // The token check's refusal says more, so it comes first.
            if (tenant !== undefined && 'caller' in resolution && !takesTenant(access.tenants, access.caller !== undefined)) return toolError(ONE_TENANT);
            return await callTool(tool, resolution, variables);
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
    if ('refused' in resolution) return toolError(resolution.refused);
    const result = await runner.execute({
      document: tool.operation.responseDocument,
      variables,
      operationName: tool.operation.name,
      caller: resolution.caller,
    });
    return toolResultOf(result);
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
      async fetch(request, requestOptions) {
        if (request.method === 'POST') {
          const refused = refusedByBody(request.headers, await request.clone().text());
          if (refused) return Response.json(jsonRpcError('badInput', refused), { status: 400 });
        }
        const response = await handler.fetch(request, requestOptions);
        const instead = (requestOptions?.authInfo?.extra?.[ACCESS] as Access | undefined)?.instead;
        if (!instead) return response;
        await response.body?.cancel();
        return new Response(instead.body, { status: instead.status, headers: instead.headers as Record<string, string> });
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
    const headers = headersOf(req);
    let access!: Access;
    // The token check, then the Origin, then a stated length over the limit (refused here, not by the adapter:
    // before any 100 Continue, and with the connection closed after the answer), then 100 Continue if asked
    // for. The body is left for the adapter to read.
    const admitted = await admitRequest(req, res, {
      body: 'leave',
      async check() {
        const result = await callerOrRefusal(() => tokenCheck.authenticate(headers), logger, { method: req.method, path: MCP_PATH });
        if (result.ok) {
          access = { caller: result.caller, tenants: result.tenants, headers };
        } else if (result.outcome === 'tenantNotNamed') {
          // The one refusal the surface goes past: a tool call can still name the tenant. No caller until it does.
          access = { caller: undefined, tenants: result.tenants, headers };
        } else if (result.outcome === 'unauthenticated') {
          return notLoggedIn(result.message, req.headers.authorization !== undefined);
        } else if (result.outcome === 'internal') {
          return refusal(500, jsonRpcError('internal', MASKED_MESSAGE));
        } else {
          return refusal(OUTCOME_CODES[result.outcome].rest, jsonRpcError(result.outcome, result.message));
        }
        // The service serves no pages, so a browser page on any other origin is refused.
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== publicOrigin) return refusal(403, jsonRpcError('notAllowed', ORIGIN_REFUSED));
        // Nothing here decompresses a body, so the size limit holds for all it can become.
        // Node undoes only the chunked transfer coding: it hands over any other still encoded.
        const encoding = req.headers['content-encoding'];
        const transfer = req.headers['transfer-encoding'];
        if ((encoding !== undefined && !/^\s*(identity)?\s*$/i.test(encoding)) || (transfer !== undefined && !/^\s*chunked\s*$/i.test(transfer))) {
          return refusal(415, jsonRpcError('badInput', COMPRESSED), { 'accept-encoding': 'identity' });
        }
        // A POST body that isn't JSON would be refused anyway: refuse it before reading it.
        if (req.method === 'POST' && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
          return refusal(415, jsonRpcError('badInput', NOT_JSON));
        }
        return undefined;
      },
      maxBodySize: limit,
      tooLarge: () => refusal(413, jsonRpcError('badInput', `The request body must not exceed ${limit} bytes.`)),
      // The generic answer a failure outside an operation gets.
      failure: { status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify(jsonRpcError('internal', MASKED_MESSAGE)) },
    }).catch((error: unknown) => {
      // admitRequest has answered with `failure` and closed: only the log is left.
      logger.error('the MCP surface failed before its handler', { method: req.method, error: errorDetails(error) });
      return undefined;
    });
    if (!admitted) return;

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
      return serve(req, res);
    },
  };
}

/** No challenge for a call that can't run anyway (its tool error says why); else the call's scope if the token lacks it. */
function scopeChallenge(tool: ToolDefinition, resolution: Resolution): ScopeChallenge | undefined {
  const scope = tool.operation.scope;
  if (!('caller' in resolution) || resolution.caller.scopes.includes(scope)) return undefined;
  return { scopes: [scope], errorDescription: `This tool needs the ${scope} scope.` };
}

function argumentsOf(params: unknown): Record<string, unknown> {
  const args = (params as { arguments?: unknown } | undefined)?.arguments;
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

/** Decodes an `Mcp-Name` header value: as sent, or the `=?base64?…?=` form for a value that isn't plain ASCII. */
function decodedNameHeader(value: string): string | undefined {
  const sentinel = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/i.exec(value);
  if (!sentinel) return value;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(sentinel[1]!, 'base64'));
  } catch {
    return undefined;
  }
}

/**
 * Why a POST body is refused before the SDK sees it, if it is: a batch (a JSON
 * array, which the SDK's 2025-era fallback would run all at once), or an
 * `Mcp-Method` or `Mcp-Name` header that disagrees with the body. Those
 * headers are never used to decide anything else: the body says which method
 * and tool a request is.
 */
/** The field of a request's params that its `Mcp-Name` header mirrors, by method. A header on any other method is refused. */
const NAME_SOURCE: Readonly<Record<string, string>> = Object.freeze({
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
});

function refusedByBody(headers: Headers, text: string): string | undefined {
  if (/^\s*\[/.test(text)) return BATCH_REFUSED;
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return undefined; // the SDK answers a parse error
  }
  if (message === null || typeof message !== 'object') return undefined;
  const { method, params } = message as { method?: unknown; params?: unknown };
  const methodHeader = headers.get('mcp-method');
  if (methodHeader !== null && methodHeader !== method) return "The Mcp-Method header must name the body's method.";
  const nameHeader = headers.get('mcp-name');
  if (nameHeader !== null) {
    const p = (params ?? {}) as Record<string, unknown>;
    const source = typeof method === 'string' ? NAME_SOURCE[method] : undefined;
    const named = source === undefined ? undefined : p[source];
    if (typeof named !== 'string' || decodedNameHeader(nameHeader) !== named) return 'The Mcp-Name header must name what the body names.';
  }
  return undefined;
}

function jsonRpcError(outcome: 'badInput' | 'notAllowed' | 'internal', message: string) {
  const code = outcome === 'badInput' ? OUTCOME_CODES.badInput.jsonrpc : outcome === 'notAllowed' ? OUTCOME_CODES.notAllowed.jsonrpc : OUTCOME_CODES.internal.jsonrpc;
  return { jsonrpc: '2.0', id: null, error: { code, message } };
}

/** A short JSON answer that refuses a request: once it is written the connection is closed, so nothing more is read from it. */
function refusal(status: number, body: object, headers: Record<string, string> = {}): Refusal {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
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
