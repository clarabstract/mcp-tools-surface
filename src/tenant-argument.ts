import type { JsonSchema } from 'graphql-input-json-schema';
import { lowerAscii, type Access } from './decision.ts';

/** The name of the argument a tool call names its tenant in. The runner refuses a service that has one of its own. */
export const TENANT_ARGUMENT = 'tenant';

const MAX_NAME_LENGTH = 40;

/**
 * Whether a tenant's name is given to a chat model. It is the rule on
 * jwt-tenant-auth's `TenantNames`, applied again here because the name is
 * someone's own text and the host could pass on any, and it refuses a name in
 * the form of an ID, which could pass for another tenant's.
 */
export function isShowableName(name: string): boolean {
  return (
    name === name.normalize('NFC') &&
    [...name].length <= MAX_NAME_LENGTH &&
    // Letters, each with the marks right after it, digits, spaces and three signs.
    /^(?:\p{L}[\p{Mn}\p{Mc}]*|[\p{Nd} \-'.])+$/u.test(name) &&
    !/\p{Default_Ignorable_Code_Point}/u.test(name) &&
    name.trim() === name &&
    !/^[0-7][0-9a-hjkmnp-tv-z]{25}$/i.test(name)
  );
}

/**
 * The tenant argument every tool takes for this request, or undefined when
 * there is nothing to choose. It is only for showing: whatever a call names is
 * the host's to accept or refuse.
 */
export function tenantArgument(access: Access): JsonSchema | undefined {
  const { tenants, tenantNames = {} } = access;
  if (access.ok && tenants.length < 2) return undefined;
  const oneOf = tenants.map((id) => {
    const name = Object.hasOwn(tenantNames, id) ? tenantNames[id] : undefined;
    return { const: lowerAscii(id), ...(name !== undefined && isShowableName(name) ? { title: name } : {}) };
  });
  const without = access.ok ? `Without it the call runs in ${lowerAscii(access.caller.tenantId)}.` : 'No tenant is chosen yet, so a call has to name one.';
  return {
    type: 'string',
    // JSON Schema allows no empty list here.
    ...(oneOf.length ? { oneOf } : {}),
    description: `The ID of the tenant to run in, written as listed. ${without}`,
  };
}
