import type { IncomingMessage } from 'node:http';
import type { NodeRequest, NodeResponse } from './types.ts';
/**
 * An answer that refuses a request: sent whole, after which the connection
 * (HTTP/1.1) or the stream (HTTP/2) is ended. `status` is a whole number
 * from 200 to 599. `Content-Length` and `Connection` are set for you: those
 * two and `Transfer-Encoding` are dropped from `headers`, whatever their
 * case. A 204 or 304 is sent without a body.
 */
export interface Refusal {
    status: number;
    headers?: Readonly<Record<string, string>>;
    body?: string | Uint8Array;
}
export interface AdmitOptions<Request extends NodeRequest = IncomingMessage> {
    /**
     * Decides from the request line and headers alone whether the request may
     * go on: return a `Refusal` to refuse it, `undefined` (or nothing) to
     * admit it. Only `undefined` admits: `false`, `null` or anything else
     * that isn't a `Refusal` counts as a failed check (see `failure`), so a
     * check that goes wrong never lets a request in. It runs before any of the
     * body is read and before any `100 Continue`, and may be async. It must
     * not read the body, and must not answer the request itself.
     */
    check(req: Request): Refusal | undefined | void | Promise<Refusal | undefined | void>;
    /**
     * What happens to the body of an admitted request:
     * - `'read'` (the default): it is read, up to `maxBodySize`.
     * - `'leave'`: it is left for the caller, or a library, to read. A stated
     *   length over `maxBodySize` is still refused, and `100 Continue` still
     *   sent if asked for; but a body with no stated length (chunked, or any
     *   HTTP/2 body without `Content-Length`) is NOT limited here: whoever
     *   reads it must enforce the limit.
     * - `'none'`: the request takes no body. Nothing is read, no length is
     *   checked and no `100 Continue` is sent; refuse a request that has a
     *   body in `check`.
     */
    body?: 'read' | 'leave' | 'none';
    /** The most bytes a body may have: a whole number, at least 1. `DEFAULT_MAX_REQUEST_BODY_SIZE` (1 MiB) when left out. */
    maxBodySize?: number;
    /** The refusal for a body over `maxBodySize`. A bare 413 when left out. */
    tooLarge?(req: Request): Refusal;
    /**
     * The answer when the check fails: `check` or `tooLarge` throws, rejects,
     * or returns something that is neither a `Refusal` nor `undefined`. A
     * bare 500 when left out. (A check that has answered the request itself
     * has failed too; its connection or stream is destroyed, there being no
     * second answer to send.)
     */
    failure?: Refusal;
}
/**
 * Admits a request or refuses it, doing the steps in the one order that
 * never reads a body it then refuses:
 *
 * 1. waits for the request's turn on its connection (HTTP/1.1 pipelining:
 *    nothing queued behind a refusal runs);
 * 2. runs `check`; a refusal is answered whole and the connection (HTTP/1.1)
 *    or the stream (HTTP/2) ended, with none of the body read;
 * 3. refuses a body whose stated length is over `maxBodySize`, the same way;
 * 4. sends `100 Continue` if the request asked for it;
 * 5. reads the body, and refuses it as soon as it passes `maxBodySize`.
 *
 * Resolves with the body (an empty Buffer when there is none) once the
 * request is admitted; with `true` for `body: 'leave'` or `'none'`; and with
 * `undefined` when the request has been dealt with and the caller must do
 * nothing more: it was refused, its client went away during the check or
 * mid-body, or its connection was dropped for holding too many requests in
 * wait. It never settles for a request whose connection closes before its
 * turn comes.
 *
 * Rejects when the check fails (see `AdmitOptions.failure`), with the error
 * thrown, AFTER answering the request with `failure` and ending it the same
 * way: the caller has only to log the error, and must not answer. It also
 * rejects, with a TypeError and nothing answered, for a `maxBodySize` that
 * isn't a whole number of bytes, at least 1.
 *
 * Works for Node's HTTP/1.1 server and for its HTTP/2 compatibility API. For
 * `100 Continue` to wait for `check`, route the server's `checkContinue`
 * event to the same listener as `request`.
 */
export declare function admitRequest<Request extends NodeRequest>(req: Request, res: NodeResponse, options: AdmitOptions<Request> & {
    body?: 'read';
}): Promise<Buffer | undefined>;
export declare function admitRequest<Request extends NodeRequest>(req: Request, res: NodeResponse, options: AdmitOptions<Request> & {
    body: 'leave' | 'none';
}): Promise<true | undefined>;
export declare function admitRequest<Request extends NodeRequest>(req: Request, res: NodeResponse, options: AdmitOptions<Request>): Promise<Buffer | true | undefined>;
