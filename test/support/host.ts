// A small host, as one that mounts the surface has to be: it makes the decision
// for each request, hands it over, and keeps what `handle` rejects with. It
// speaks HTTP/1.1 or HTTP/2.
import http from 'node:http';
import http2 from 'node:http2';
import type net from 'node:net';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { callerOrRefusal, type FailureLogger, type TokenCheck } from 'jwt-tenant-auth';
import { headersOf, type NodeRequest, type NodeResponse } from 'node-http-refusal';

export const METADATA_URL = 'https://shelf.example.test/.well-known/oauth-protected-resource/mcp';
export const ORIGIN = 'https://shelf.example.test';
export const MODERN = '2026-07-28';

/** Deals with one request: usually a surface's `handle`, with the decision made. */
export type Serve = (req: NodeRequest, res: NodeResponse) => Promise<void>;

export interface Host {
  readonly url: string;
  readonly port: number;
  /** What each `serve` that rejected did so with, in order. */
  readonly failures: unknown[];
  /** How many requests `serve` has settled for. */
  settled(): number;
  /** Waits until `serve` has settled for `count` requests. */
  untilSettled(count: number): Promise<void>;
  close(): Promise<void>;
}

export async function startHost(serve: Serve, protocol: 'http1' | 'http2' = 'http1'): Promise<Host> {
  const failures: unknown[] = [];
  let settled = 0;
  const listener = (req: NodeRequest, res: NodeResponse) => {
    void serve(req, res)
      .catch((error: unknown) => failures.push(error))
      .finally(() => settled++);
  };
  const server = protocol === 'http1' ? http.createServer(listener) : http2.createServer(listener);
  server.on('checkContinue', listener);
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (session: http2.ServerHttp2Session) => sessions.add(session));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    failures,
    settled: () => settled,
    async untilSettled(count) {
      const deadline = Date.now() + 5000;
      while (settled < count) {
        if (Date.now() > deadline) throw new Error(`only ${settled} of ${count} requests were dealt with`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        if ('closeAllConnections' in server) server.closeAllConnections();
        for (const session of sessions) session.destroy();
        server.close(() => resolve());
      }),
  };
}

/** The decision a real host makes with jwt-tenant-auth's token check. It empties the token's header once it has read it. */
export async function decisionFor(req: NodeRequest, tokenCheck: Pick<TokenCheck, 'authenticate' | 'authenticateInTenant'>, logger: FailureLogger) {
  const sent = { ...req.headers };
  const headers = headersOf({ headers: sent } as NodeRequest);
  const result = await callerOrRefusal(() => tokenCheck.authenticate(headers), logger);
  if (req.headers.authorization !== undefined) req.headers.authorization = '';
  if (!result.ok && result.outcome !== 'tenantNotNamed') return result;
  return {
    ...result,
    async callerInTenant(tenant: string) {
      const found = await callerOrRefusal(() => tokenCheck.authenticateInTenant(headers, tenant), logger);
      // It always names a tenant, so this is never the answer.
      if (!found.ok && found.outcome === 'tenantNotNamed') throw new Error('a tenant was named');
      return found;
    },
  };
}

/** The headers every request of an MCP client has. */
export const CLIENT_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

export interface RpcMessage {
  jsonrpc?: string;
  id?: unknown;
  result?: Record<string, unknown> & { isError?: boolean; content?: { type: string; text: string }[]; tools?: Record<string, unknown>[] };
  error?: { code: number; message: string; data?: unknown };
}

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  /** The body's JSON object, alone or as the one event of a stream. */
  readonly message: RpcMessage;
}

/** One JSON-RPC request, in the 2026-07-28 revision with the headers and metadata that one asks for, or in an older one. */
export function rpc(method: string, params: Record<string, unknown> = {}, mode: 'modern' | 'legacy' = 'legacy', id: unknown = 1) {
  if (mode === 'legacy') return { headers: { ...CLIENT_HEADERS } as Record<string, string>, body: { jsonrpc: '2.0', id, method, params } };
  const _meta = { [PROTOCOL_VERSION_META_KEY]: MODERN, [CLIENT_INFO_META_KEY]: { name: 'test', version: '1' }, [CLIENT_CAPABILITIES_META_KEY]: {} };
  const named = { 'tools/call': params['name'], 'resources/read': params['uri'] }[method];
  const name = named === undefined ? {} : { 'mcp-name': String(named) };
  return {
    headers: { ...CLIENT_HEADERS, 'mcp-protocol-version': MODERN, 'mcp-method': method, ...name } as Record<string, string>,
    body: { jsonrpc: '2.0', id, method, params: { ...params, _meta } },
  };
}

/** Sends a body and reads the whole answer. */
export async function send(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const res = await fetch(url, { method: 'POST', headers: { ...CLIENT_HEADERS, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  let message = {};
  if (res.headers.get('content-type') === 'text/event-stream') {
    const events = text.split('\n\n').filter(Boolean);
    if (events.length !== 1) throw new Error(`the stream holds ${events.length} events: ${text}`);
    message = JSON.parse(/^data: (.*)$/m.exec(events[0]!)![1]!);
  } else if (text) {
    message = JSON.parse(text);
  }
  return { status: res.status, headers: res.headers, text, message };
}

export async function ask(url: string, method: string, params: Record<string, unknown> = {}, mode: 'modern' | 'legacy' = 'legacy', headers: Record<string, string> = {}) {
  const request = rpc(method, params, mode);
  return send(url, request.body, { ...request.headers, ...headers });
}
