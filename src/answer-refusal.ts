import type { CheckFailed, Refused, TenantNotNamed } from 'jwt-tenant-auth';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';
import { admit, sentToken } from './admission.ts';
import { isMetadataUrl, refusalAnswer } from './answers.ts';
import { isRefusal, isTenantNotNamed } from './decision.ts';
import type { McpChallengeSettings } from './types.ts';

/**
 * Answers a request that the host's token check gave no caller for,
 * in MCP's form. It needs no service set up, so the host uses it at
 * the MCP path while MCP is off too, and nobody can tell from a
 * refusal whether it is on:
 *
 * | Refusal | Answer |
 * | --- | --- |
 * | `unauthenticated` | 401, with the login challenge |
 * | `notAllowed` | 403 |
 * | `badInput`, `tenantNotNamed` | 400 |
 * | `internal` | 500 |
 *
 * The login challenge is a `WWW-Authenticate` of `Bearer` with
 * `resource_metadata`, the metadata's address, and no `scope`: a
 * client takes the scopes from the metadata, so the answer shows
 * nothing of the service but its public address. When the request has
 * an `Authorization` header, it also has `error="invalid_token"` and
 * an `error_description`, in the form `McpSurface` gives. A header
 * with an empty value counts as sent, like any other: only whether
 * it's there matters, and its value is never read. So the host can
 * empty the header before it hands the request on. The body is
 * JSON, with `error`, always `invalid_token`, and
 * `error_description`. It is at most 1 KiB: a message that would make
 * it longer is replaced by `A valid bearer token is required.`
 *
 * No other answer has a challenge, since signing in again would
 * change nothing. Its body is a JSON-RPC error with a null `id`, the
 * runner's `jsonrpc` code for the outcome, and the refusal's message,
 * or `Unexpected error.` for the 500. For `tenantNotNamed` the code
 * is that for `badInput`, and no answer ever lists the tenants.
 *
 * The answer depends on the kind of refusal and its message, on the
 * metadata's address, which is at the public address, and on nothing
 * of the request but whether it has an `Authorization` header and
 * whether it is a HEAD, which gets no body. None of the request's own
 * body is read and no `100 Continue` is sent. Afterwards the
 * connection closes on HTTP/1.1, and the stream ends on HTTP/2. It is
 * safe to call concurrently, and resolves once the request is dealt
 * with. It has `Cache-Control: no-store`, as every answer has.
 *
 * @throws {TypeError} (by rejecting, with nothing answered) `refusal`
 *   is none of the five, or `settings` isn't as
 *   `McpChallengeSettings` says.
 */
export async function answerMcpRefusal(
  req: NodeRequest,
  res: NodeResponse,
  refusal: Refused | TenantNotNamed | CheckFailed,
  settings: McpChallengeSettings,
): Promise<void> {
  if (!isRefusal(refusal) && !isTenantNotNamed(refusal)) throw new TypeError("refusal must be one of the token check's refusals");
  const resourceMetadataUrl = settings?.resourceMetadataUrl;
  if (!isMetadataUrl(resourceMetadataUrl)) throw new TypeError('resourceMetadataUrl must be an absolute http or https URL');
  const answer = refusalAnswer(refusal, resourceMetadataUrl, sentToken(req));
  await admit(req, res, { body: 'none', check: () => answer });
}
