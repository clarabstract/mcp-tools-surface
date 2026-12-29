// One shelf service per test file: a real command runner on its own test
// database, jwt-tenant-auth's real token check against its local issuer, and
// the MCP surface in a small host.
import { createCommandRunner, IDEMPOTENCY_KEY_TABLE_SQL, OPERATION_RUN_TABLE_SQL, newId, type CommandRunner } from 'graphql-command-runner';
import { createTokenCheck, type FailureLogger, type TokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer, type LocalTokenRequest } from 'jwt-tenant-auth/local-issuer';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpSurface } from '../../src/index.ts';
import { handlers, shelfDefinition, shelfTables } from '../fixtures/shelf/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from './cluster.ts';
import { decisionFor, METADATA_URL, startHost, type Host } from './host.ts';

export const AUDIENCE = 'https://shelf.example.test/mcp';
export const READ = 'shelf:read';
export const WRITE = 'shelf:write';
export const ADMIN = 'shelf:admin';

export interface LogLine {
  level: 'error' | 'warn' | 'failure';
  message: string;
  details?: Record<string, unknown>;
}

export interface TestService extends Host {
  issuer: LocalIssuer;
  runner: CommandRunner;
  tokenCheck: TokenCheck;
  db: TestDatabase;
  /** What the runner and the token check logged. */
  logs: LogLine[];
  /** A token for a new user in `tenants` (tenant -> roles); the first tenant is the default unless `defaultTenant` says otherwise. */
  token(request?: Partial<LocalTokenRequest>): Promise<string>;
  /** A connected MCP client from the SDK: in the 2025 era (initialize), or pinned to the 2026-07-28 revision. */
  client(token: string, options?: { headers?: Record<string, string>; mode?: 'legacy' | 'modern'; fetch?: typeof fetch }): Promise<Client>;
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

export async function startService(label: string): Promise<TestService> {
  const db = await createTestDatabase(label);
  await db.migrate(`${shelfTables(ROLES.service)}\n${IDEMPOTENCY_KEY_TABLE_SQL}\nGRANT SELECT, INSERT, UPDATE ON idempotency_key TO ${ROLES.service};\n${OPERATION_RUN_TABLE_SQL}\nGRANT INSERT ON operation_run TO ${ROLES.service};`);
  const sql = db.connect(ROLES.service);
  const logs: LogLine[] = [];
  const logger: FailureLogger = {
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
  const surface = createMcpSurface({ runner, resourceMetadataUrl: METADATA_URL });
  const host = await startHost(async (req, res) => surface.handle(req, res, await decisionFor(req, tokenCheck, logger)));
  const clients: Client[] = [];

  return {
    ...host,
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
      const transport = new StreamableHTTPClientTransport(new URL(host.url), {
        requestInit: { headers: { authorization: `Bearer ${token}`, ...options.headers } },
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      await client.connect(transport);
      clients.push(client);
      return client;
    },
    async close() {
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
      await host.close();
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
