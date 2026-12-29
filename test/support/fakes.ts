// The shelf service's real description, with a runner that runs nothing and
// decisions made by hand, for what the real token check and runner never do.
import { describeService, type Caller, type ExecuteRequest, type ExecuteResult, type ServiceDefinition } from 'graphql-command-runner';
import type { CallerInTenant, McpHostDecision, McpSurfaceOptions } from '../../src/index.ts';
import { createMcpSurface } from '../../src/index.ts';
import { shelfDefinition } from '../fixtures/shelf/service.ts';
import { METADATA_URL, startHost, type Host } from './host.ts';

export const READ = 'shelf:read';
export const WRITE = 'shelf:write';
export const ADMIN = 'shelf:admin';

export const USER = '01jdq8m2k4t9v6x3c5b7n0p2r0';
export const TENANT_A = '01jdq8m2k4t9v6x3c5b7n0p2ra';
export const TENANT_B = '01jdq8m2k4t9v6x3c5b7n0p2rb';
export const TENANT_C = '01jdq8m2k4t9v6x3c5b7n0p2rc';

export type Runner = McpSurfaceOptions['runner'];
type Execute = (request: ExecuteRequest) => Promise<ExecuteResult>;

export interface FakeRunner extends Runner {
  /** Every request `execute` was given. */
  readonly executed: ExecuteRequest[];
}

/** A runner for a real description. Its `countedRoles` is the runner's rule; its `execute` says `ok` unless told otherwise. */
export function fakeRunner(execute: Execute = async () => ({ outcome: 'ok', result: 'done' }) as unknown as ExecuteResult, definition: ServiceDefinition = shelfDefinition()): FakeRunner {
  const service = describeService(definition);
  const executed: ExecuteRequest[] = [];
  return {
    service,
    executed,
    countedRoles: ({ roles, scopes }) => service.roles.filter(({ name, chat }) => roles.includes(name) && (chat || scopes.includes(service.scopes.admin))).map(({ name }) => name),
    execute(request) {
      executed.push(request);
      return execute(request);
    },
  };
}

/** The shelf service with its schema's text changed. */
export function shelfWith(from: string, to: string): ServiceDefinition {
  const definition = shelfDefinition();
  if (!definition.schema.includes(from)) throw new Error(`the schema has no ${from}`);
  return { ...definition, schema: definition.schema.replace(from, to) };
}

export function caller(tenantId = TENANT_A, roles = ['MEMBER'], scopes = [READ, WRITE]): Caller {
  return { userId: USER, tenantId, roles, scopes };
}

export const NOT_LISTED = 'Not allowed: the token does not list the caller in that tenant.';

/** A decision, over the callers a token gives: the first is the one chosen, unless none is. */
export function decision(callers: readonly Caller[] = [caller()], options: { chosen?: boolean; tenantNames?: Record<string, string>; callerInTenant?: CallerInTenant } = {}): McpHostDecision {
  const tenants = callers.map(({ tenantId }) => tenantId);
  const { tenantNames } = options;
  const listed = { tenants, ...(tenantNames ? { tenantNames } : {}) };
  const callerInTenant: CallerInTenant =
    options.callerInTenant ??
    (async (tenant) => {
      const found = callers.find(({ tenantId }) => tenantId.toLowerCase() === tenant.toLowerCase());
      return found ? { ok: true, caller: found, ...listed } : { ok: false, outcome: 'notAllowed', message: NOT_LISTED };
    });
  if (options.chosen === false) return { ok: false, outcome: 'tenantNotNamed', message: 'Name a tenant.', ...listed, callerInTenant };
  return { ok: true, caller: callers[0]!, ...listed, callerInTenant };
}

export interface FakeHost extends Host {
  readonly runner: FakeRunner;
}

/** A host whose every request gets `decide()` as its decision. */
export async function startFakeHost(
  decide: unknown = decision(),
  options: Partial<McpSurfaceOptions> & { execute?: Execute; protocol?: 'http1' | 'http2'; runner?: FakeRunner } = {},
): Promise<FakeHost> {
  const { execute, protocol, runner = fakeRunner(execute), ...rest } = options;
  const surface = createMcpSurface({ runner, resourceMetadataUrl: METADATA_URL, ...rest });
  const decided = typeof decide === 'function' ? (decide as () => unknown) : () => decide;
  const host = await startHost((req, res) => surface.handle(req, res, decided() as McpHostDecision), protocol);
  return { ...host, runner };
}
