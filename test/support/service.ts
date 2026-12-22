// One shelf service per test file: a real command runner on its own test
// database, jwt-tenant-auth's real token check against its local issuer, and
// the MCP surface on a real Node HTTP server.
import http from 'node:http';
import net from 'node:net';
import { createCommandRunner, IDEMPOTENCY_KEY_TABLE_SQL, newId, type CommandRunner } from 'graphql-command-runner';
import { createTokenCheck, type TokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer, type LocalTokenRequest } from 'jwt-tenant-auth/local-issuer';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpSurface, type Logger, type McpSurfaceOptions } from '../../src/index.ts';
import { handlers, shelfDefinition, shelfTables } from '../fixtures/shelf/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from './cluster.ts';

export const AUDIENCE = 'https://shelf.example.test/mcp';
export const METADATA_URL = 'https://shelf.example.test/.well-known/oauth-protected-resource/mcp';
export const READ = 'shelf:read';
export const WRITE = 'shelf:write';

export interface LogLine {
  level: 'error' | 'warn' | 'failure';
  message: string;
  details?: Record<string, unknown>;
}

export interface TestService {
  url: string;
  port: number;
  issuer: LocalIssuer;
  runner: CommandRunner;
  tokenCheck: TokenCheck;
  db: TestDatabase;
  logs: LogLine[];
  /** A token for a new user in `tenants` (tenant -> roles); the first tenant is the default unless `defaultTenant` says otherwise. */
  token(request?: Partial<LocalTokenRequest>): Promise<string>;
  /** A connected MCP client from the SDK: in the 2025 era (initialize), or pinned to the 2026-07-28 revision. */
  client(token: string, options?: { headers?: Record<string, string>; mode?: 'legacy' | 'modern'; fetch?: typeof fetch }): Promise<Client>;
  /** Another server on the same runner, with the surface given other options. */
  serve(options: Partial<McpSurfaceOptions>): Promise<{ url: string; port: number; close(): Promise<void> }>;
  close(): Promise<void>;
}

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

/** A new ID in its wire form, as a token or a client carries it: a UUIDv7 as 26 Crockford base32 characters. */
export function newWireId(): string {
  let value = BigInt(`0x${newId().replaceAll('-', '')}`);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = CROCKFORD[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

export const tenantA = newWireId();
export const tenantB = newWireId();

async function listen(options: McpSurfaceOptions) {
  const surface = createMcpSurface(options);
  const server = http.createServer({ requestTimeout: 10_000 }, (req, res) => {
    req.on('error', () => {});
    void surface.handle(req, res);
  });
  server.on('checkContinue', (req, res) => void surface.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function startService(label: string): Promise<TestService> {
  const db = await createTestDatabase(label);
  await db.migrate(`${shelfTables(ROLES.service)}\n${IDEMPOTENCY_KEY_TABLE_SQL}\nGRANT SELECT, INSERT, UPDATE ON idempotency_key TO ${ROLES.service};`);
  const sql = db.connect(ROLES.service);
  const logs: LogLine[] = [];
  const logger: Logger = {
    error: (message, details) => logs.push({ level: 'error', message, ...(details ? { details } : {}) }),
    warn: (message, details) => logs.push({ level: 'warn', message, ...(details ? { details } : {}) }),
  };
  const runner = await createCommandRunner({
    ...shelfDefinition(),
    handlers,
    sql,
    logFailure: (failure) => logs.push({ level: 'failure', message: 'internal outcome', details: { ...failure } }),
  });
  const issuer = await startLocalIssuer({ mode: 'test' });
  const tokenCheck = createTokenCheck({ mode: 'test', audience: AUDIENCE, trustedIssuers: [issuer.trustedIssuer] });
  const base: McpSurfaceOptions = { runner, tokenCheck, resourceMetadataUrl: METADATA_URL, logger };
  const main = await listen(base);
  const extra: { close(): Promise<void> }[] = [];
  const clients: Client[] = [];

  return {
    ...main,
    issuer,
    runner,
    tokenCheck,
    db,
    logs,
    token(request = {}) {
      const tenants = request.tenants ?? { [tenantA]: ['MEMBER'] };
      return issuer.issueToken({
        audience: AUDIENCE,
        userId: newWireId(),
        tenants,
        defaultTenant: Object.keys(tenants)[0],
        scopes: [READ, WRITE],
        ...request,
      });
    },
    async client(token, options = {}) {
      const client = new Client({ name: 'test-client', version: '1.0.0' }, { versionNegotiation: { mode: options.mode === 'modern' ? { pin: '2026-07-28' } : 'legacy' } });
      const transport = new StreamableHTTPClientTransport(new URL(main.url), {
        requestInit: { headers: { authorization: `Bearer ${token}`, ...options.headers } },
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      await client.connect(transport);
      clients.push(client);
      return client;
    },
    async serve(options) {
      const server = await listen({ ...base, ...options });
      extra.push(server);
      return server;
    },
    async close() {
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
      await Promise.all(extra.map((s) => s.close()));
      await main.close();
      await issuer.close();
      await db.drop();
    },
  };
}

/** The JSON a tool result's one text block holds. */
export function parsed(result: { content?: unknown }): unknown {
  const content = result.content as { type: string; text: string }[];
  return JSON.parse(content[0]!.text);
}

/** The text of a tool result's one text block. */
export function textOf(result: { content?: unknown }): string {
  return (result.content as { type: string; text: string }[])[0]!.text;
}
