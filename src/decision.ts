// Whether what the host hands over is what its type says. Its form decides who
// a call runs as, so nothing that only looks like a caller gets past this.
import type { Authenticated, CheckFailed, Refused, TenantNotNamed } from 'jwt-tenant-auth';
import type { CallerInTenant, McpHostDecision } from './types.ts';

/** A decision that lets a request go on. */
export type Access = Extract<McpHostDecision, { callerInTenant: CallerInTenant }>;

type Unknown<T> = { readonly [K in keyof T]?: unknown };

const REFUSED: ReadonlySet<unknown> = new Set(['unauthenticated', 'notAllowed', 'badInput'] satisfies Refused['outcome'][]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isStrings = (value: unknown): boolean => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/** `check(value)`, where a value that throws when it's read isn't what was asked for. */
function holds<T>(value: unknown, check: (value: Unknown<T>) => boolean): boolean {
  try {
    return isObject(value) && check(value as Unknown<T>);
  } catch {
    return false;
  }
}

function hasTenants({ tenants, tenantNames }: Unknown<Authenticated>): boolean {
  return isStrings(tenants) && (tenantNames === undefined || (isObject(tenantNames) && Object.values(tenantNames).every((name) => name === undefined || typeof name === 'string')));
}

export function isAuthenticated(value: unknown): value is Authenticated {
  return holds<Authenticated>(value, (result) => {
    const caller = result.caller as Unknown<Authenticated['caller']> | null | undefined;
    if (result.ok !== true || !isObject(caller)) return false;
    return typeof caller.userId === 'string' && typeof caller.tenantId === 'string' && isStrings(caller.roles) && isStrings(caller.scopes) && hasTenants(result);
  });
}

export function isTenantNotNamed(value: unknown): value is TenantNotNamed {
  return holds<TenantNotNamed>(value, (result) => result.ok === false && result.outcome === 'tenantNotNamed' && typeof result.message === 'string' && hasTenants(result));
}

/** A refusal that nothing can be done with: `Refused` or `CheckFailed`. */
export function isRefusal(value: unknown): value is Refused | CheckFailed {
  return holds<Refused>(value, ({ ok, outcome, message }) => ok === false && (outcome === 'internal' || (REFUSED.has(outcome) && typeof message === 'string')));
}

export function isAccess(value: unknown): value is Access {
  return (isAuthenticated(value) || isTenantNotNamed(value)) && holds<Access>(value, ({ callerInTenant }) => typeof callerInTenant === 'function');
}

/** An ID as the token check writes it: A to Z in lower case, and nothing else changed. */
export function lowerAscii(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * The host's answer for one tenant: the caller there, or its refusal. Throws
 * when it is neither, or is a caller anywhere else, so that a call never runs
 * in another tenant than the one it named.
 */
export async function inTenant(access: Access, tenant: string): Promise<Authenticated | Refused | CheckFailed> {
  const result: unknown = await access.callerInTenant(tenant);
  if (isRefusal(result)) return result;
  if (!isAuthenticated(result)) throw new Error('callerInTenant gave neither a caller nor a refusal');
  if (result.caller.tenantId !== lowerAscii(tenant)) throw new Error('callerInTenant gave a caller in another tenant than the one named');
  return result;
}
