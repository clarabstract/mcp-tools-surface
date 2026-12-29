// What a request is refused for before the SDK sees it: first by its method and
// headers alone, then by its body.
import { OUTCOME_CODES } from 'graphql-command-runner';
import type { NodeRequest } from 'node-http-refusal';
import { valuesOf } from './admission.ts';
import { rpcError, type Answer, type RpcId } from './answers.ts';

const BAD_INPUT = OUTCOME_CODES.badInput.jsonrpc;
const PARSE_ERROR = -32700;
/** MCP's own code for a header that doesn't match the body. */
const HEADER_MISMATCH = -32020;

const ACCEPTED_TYPES = ['application/json', 'text/event-stream'];

const tooEncoded = (header: string) =>
  rpcError(415, BAD_INPUT, `The request body must be sent as it is, with no ${header}.`, null, { 'accept-encoding': 'identity' });

/** The media types an `Accept` writes out, without their parameters. A quoted parameter can hold a comma, so those go first. */
function acceptedTypes(req: NodeRequest): string[] {
  const unquoted = valuesOf(req, 'accept').join(',').replace(/"(?:[^"\\]|\\.)*"?/g, '');
  return unquoted.split(',').map((range) => range.split(';')[0]!.trim().toLowerCase());
}

/** Why a request is refused by its method and headers, if it is. The order is the contract's. A stated length is left to `admitRequest`. */
export function refusedByHead(req: NodeRequest, ownOrigin: string): Answer | undefined {
  /** Whether the header was sent, and isn't once and `wanted`. */
  const isOther = (name: string, wanted: RegExp | string) => {
    const values = valuesOf(req, name);
    return values.length > 0 && !(values.length === 1 && (typeof wanted === 'string' ? values[0] === wanted : wanted.test(values[0]!)));
  };
  if (isOther('origin', ownOrigin)) return rpcError(403, OUTCOME_CODES.notAllowed.jsonrpc, "Requests from other origins than the service's own are not served.");
  if (req.method !== 'POST') return rpcError(405, BAD_INPUT, 'Only POST is served here.', null, { allow: 'POST' });
  // Nothing here decompresses a body, and Node undoes only the chunked coding.
  if (isOther('content-encoding', /^identity$/i)) return tooEncoded('Content-Encoding but identity');
  if (isOther('transfer-encoding', /^chunked$/i)) return tooEncoded('Transfer-Encoding but chunked');
  if (valuesOf(req, 'content-type').length === 0 || isOther('content-type', /^application\/json[ \t]*(;|$)/i)) {
    return rpcError(415, BAD_INPUT, 'The request body must be sent as application/json.');
  }
  const accepted = acceptedTypes(req);
  if (!ACCEPTED_TYPES.every((type) => accepted.includes(type))) return rpcError(406, BAD_INPUT, `The Accept header must name both ${ACCEPTED_TYPES.join(' and ')}.`);
  return undefined;
}

/** The field of a request's params that its `Mcp-Name` header repeats, by method. No other method has the header. */
const NAME_SOURCE: ReadonlyMap<unknown, string> = new Map([
  ['tools/call', 'name'],
  ['prompts/get', 'name'],
  ['resources/read', 'uri'],
  ['tasks/get', 'taskId'],
  ['tasks/update', 'taskId'],
  ['tasks/cancel', 'taskId'],
]);

/** An `Mcp-Name` value as text: as sent, or decoded from the `=?base64?...?=` form MCP has for a name a header can't hold. */
function decodedName(value: string): string | undefined {
  const encoded = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/i.exec(value);
  if (!encoded) return value;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(encoded[1]!, 'base64'));
  } catch {
    return undefined;
  }
}

const fieldOf = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null && Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined;

/** The request's own `id`, when it is one an answer can repeat. */
export function idOf(message: unknown): RpcId {
  const id = fieldOf(message, 'id');
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** Whether a header that repeats something of the body was sent and says anything else. */
function isUnlike(req: NodeRequest, message: unknown): boolean {
  const method = fieldOf(message, 'method');
  const methods = valuesOf(req, 'mcp-method');
  if (methods.length > 1 || (methods.length === 1 && methods[0] !== method)) return true;
  const names = valuesOf(req, 'mcp-name');
  if (names.length === 0) return false;
  const source = NAME_SOURCE.get(method);
  const name = source === undefined ? undefined : fieldOf(fieldOf(message, 'params'), source);
  return names.length > 1 || typeof name !== 'string' || decodedName(names[0]!) !== name;
}

/** The body's one JSON-RPC message, or why it is refused. In 2026-07-28 the SDK also refuses a request that lacks one of the two headers. */
export function readMessage(req: NodeRequest, body: Buffer): { readonly message: unknown } | { readonly refused: Answer } {
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return { refused: rpcError(400, PARSE_ERROR, 'Parse error: the request body is not JSON in UTF-8.') };
  }
  if (Array.isArray(message)) return { refused: rpcError(400, BAD_INPUT, 'Batches are not served: send one JSON-RPC message per request.') };
  if (isUnlike(req, message)) return { refused: rpcError(400, HEADER_MISMATCH, 'The Mcp-Method and Mcp-Name headers must say what the body says.', idOf(message)) };
  return { message };
}
