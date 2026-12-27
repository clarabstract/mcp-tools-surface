import type { NodeRequest, NodeResponse } from './types.ts';
/**
 * The path of a request target, to be compared exactly and case-sensitively:
 * only the query string is cut, nothing is decoded or normalised, so
 * `/%69tems`, `//items`, `/items/` and `/ITEMS` are each their own path.
 * Only an origin-form target (starting with `/`) has a path; an
 * absolute-form target (`http://host/items`), `*` or none gets null.
 */
export declare function requestPath(target: string | undefined): string | null;
/** A request's headers read by name, in any case; a repeated header's values joined with `, `. A WHATWG `Headers` reads the same. */
export declare function headersOf(req: NodeRequest): {
    get(name: string): string | null;
};
/** Whether the request says it has a body: chunked, or a length other than 0. */
export declare function hasBody(req: NodeRequest): boolean;
/**
 * Sends `100 Continue` to an HTTP/1.1 or HTTP/2 request that asked for it, unless an
 * answer has already been started. Call it once every check the headers
 * allow has passed: the server must route `checkContinue` to the same
 * listener as `request`, so that Node sends none by itself.
 */
export declare function sendContinueIfAsked(req: NodeRequest, given: NodeResponse): void;
/** The body size limit `admitRequest` uses when it is given none: 1 MiB. */
export declare const DEFAULT_MAX_REQUEST_BODY_SIZE: number;
/** Whether `value` can be a body size limit: a whole number of bytes, at least 1. */
export declare function isBodySizeLimit(value: unknown): value is number;
/** What `readBody` gives for a body over its limit. */
export declare const TOO_LARGE: unique symbol;
/**
 * The body, or `TOO_LARGE` as soon as it passes `limit` bytes, whether or not
 * a length was stated: reading then stops, and the request is left paused
 * for an answer that closes the connection. Rejects if the request closes
 * before its body ends (the client went away).
 */
export declare function readBody(given: NodeRequest, limit: number): Promise<Buffer | typeof TOO_LARGE>;
