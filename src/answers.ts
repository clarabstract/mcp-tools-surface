// The answers this package writes itself, whole: JSON-RPC errors, the answers
// to a refusal, and the two challenges. None depends on the request but where
// its own comment says so.
import { OUTCOME_CODES } from 'graphql-command-runner';
import type { CheckFailed, Refused, TenantNotNamed } from 'jwt-tenant-auth';
import type { Refusal } from 'node-http-refusal';

/** One whole answer. */
export type Answer = Required<Pick<Refusal, 'status' | 'headers'>> & { readonly body: string };

/** What a request's JSON-RPC answer may carry as its `id`. */
export type RpcId = string | number | null;

/** What a caller sees of any failure. The cause goes only to the host. */
export const UNEXPECTED = 'Unexpected error.';

const NO_VALID_TOKEN = 'A valid bearer token is required.';
/** The most bytes the body of a 401 has. */
const MAX_LOGIN_BODY_SIZE = 1024;

/** The text a quoted string of a header can hold as it is: printable ASCII with no `"` or `\`. */
const HEADER_TEXT = /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/;

export function jsonAnswer(status: number, body: object, headers: Record<string, string> = {}): Answer {
  return { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body: JSON.stringify(body) };
}

export function rpcError(status: number, code: number, message: string, id: RpcId = null, headers: Record<string, string> = {}): Answer {
  return jsonAnswer(status, { jsonrpc: '2.0', id, error: { code, message } }, headers);
}

/** The 500 for a failure of this package or the host. */
export function failureAnswer(id: RpcId = null): Answer {
  return rpcError(500, OUTCOME_CODES.internal.jsonrpc, UNEXPECTED, id);
}

/** Whether `value` can be the metadata's address: an absolute http or https URL that a header can hold as it is. */
export function isMetadataUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value) && HEADER_TEXT.test(value) && !value.includes(' ') && URL.canParse(value);
}

/** The answer to a request the token check gave no caller for. `sentToken` says whether the request has an `Authorization` header. */
export function refusalAnswer(refusal: Refused | TenantNotNamed | CheckFailed, resourceMetadataUrl: string, sentToken: boolean): Answer {
  switch (refusal.outcome) {
    case 'unauthenticated':
      return loginChallenge(refusal.message, resourceMetadataUrl, sentToken);
    case 'notAllowed':
      return rpcError(403, OUTCOME_CODES.notAllowed.jsonrpc, refusal.message);
    case 'badInput':
    case 'tenantNotNamed':
      return rpcError(400, OUTCOME_CODES.badInput.jsonrpc, refusal.message);
    case 'internal':
      return failureAnswer();
  }
}

function loginChallenge(reason: string, resourceMetadataUrl: string, sentToken: boolean): Answer {
  const bodyWith = (description: string) => ({ error: 'invalid_token', error_description: description });
  const message = Buffer.byteLength(JSON.stringify(bodyWith(reason))) <= MAX_LOGIN_BODY_SIZE ? reason : NO_VALID_TOKEN;
  const error = sentToken ? `error="invalid_token", error_description="${HEADER_TEXT.test(message) ? message : NO_VALID_TOKEN}", ` : '';
  return jsonAnswer(401, bodyWith(message), { 'www-authenticate': `Bearer ${error}resource_metadata="${resourceMetadataUrl}"` });
}

/** The 403 that tells a client to ask for `scope` and try again. */
export function scopeChallenge(scope: string, resourceMetadataUrl: string): Answer {
  const body = { error: 'insufficient_scope', error_description: `This tool needs the scope ${scope}.` };
  const challenge = `Bearer error="${body.error}", error_description="${body.error_description}", scope="${scope}", resource_metadata="${resourceMetadataUrl}"`;
  return jsonAnswer(403, body, { 'www-authenticate': challenge });
}
