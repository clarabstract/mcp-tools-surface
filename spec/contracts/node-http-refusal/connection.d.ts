import type { NodeRequest, NodeResponse } from './types.ts';
/**
 * The most requests that may wait on one connection behind a request not yet
 * answered. One more and the connection is dropped at once, unanswered.
 */
export declare const MAX_WAITING_REQUESTS = 8;
/**
 * Destroys the connection once the answer now being written (which must carry
 * `Connection: close`) has been handed to the operating system. Nothing more
 * is read from it: a client still sending its body may see a reset instead of
 * the answer.
 *
 * Over HTTP/2 the connection is every caller's, so only this request's stream
 * ends: once the whole answer is written, a request still open is reset with
 * NO_ERROR (RFC 9113 section 8.1), which tells the client to send no more of
 * its body, and whatever of the body Node already holds is dropped. The
 * session stays open, and its other streams are untouched. For a HEAD over
 * HTTP/2, call this after the answer has been ended, not before: Node gives
 * no sign that a HEAD's answer is out.
 */
export declare function closeConnectionAfterAnswer(req: NodeRequest, res: NodeResponse): void;
/**
 * Runs `handle` for a request only when it is this connection's turn.
 *
 * Node parses requests pipelined on one connection as they arrive and hands
 * each to the server at once, before the one ahead of it is answered. So a
 * request whose answer is queued behind another waits until Node gives it the
 * connection, which Node never does after an answer that closes it: nothing
 * pipelined behind a refusal runs. At most `MAX_WAITING_REQUESTS` wait on one
 * connection; one more drops the connection at once, unanswered.
 *
 * HTTP/2 has no pipelining: its streams are independent, so each runs at
 * once. The server's `maxConcurrentStreams` bounds them.
 */
export declare function takeRequestInTurn(req: NodeRequest, given: NodeResponse, handle: () => void | Promise<void>): void | Promise<void>;
/**
 * Answers and ends the connection: writes `status`, `headers` and `body` with
 * `Content-Length` and `Connection: close`, then destroys the connection once
 * the answer is written, so nothing more of the request is read. A HEAD gets
 * the headers only, and a 204 or 304 no body and no `Content-Length`. Header
 * names are sent in lowercase; `Content-Length`, `Connection` and
 * `Transfer-Encoding` among `headers` are dropped, in any case. When an
 * answer has already been started, the connection is destroyed at once
 * instead.
 *
 * Over HTTP/2 it ends the request's stream where HTTP/1.1 ends the
 * connection (see `closeConnectionAfterAnswer`), and sends no `Connection`
 * header, which HTTP/2 forbids.
 */
export declare function answerAndClose(req: NodeRequest, given: NodeResponse, status: number, headers?: Readonly<Record<string, string>>, body?: string | Uint8Array): void;
