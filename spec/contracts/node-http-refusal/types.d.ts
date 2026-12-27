import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
/** A request from Node's HTTP/1.1 server, or from its HTTP/2 server's compatibility API. */
export type NodeRequest = IncomingMessage | Http2ServerRequest;
/** The response that goes with it. */
export type NodeResponse = ServerResponse | Http2ServerResponse;
