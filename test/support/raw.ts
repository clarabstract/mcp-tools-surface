// HTTP over a raw socket, to see exactly what the server sends and when it
// closes the connection.
import http2 from 'node:http2';
import net from 'node:net';

export interface RawExchange {
  /** Everything the server sent, as text. */
  text: string;
  /** The status of the first response (after any 100 Continue). */
  status: number;
  /** Whether the server sent `100 Continue`. */
  continued: boolean;
  /** Whether the server closed (or reset) the connection. */
  closed: boolean;
  /** Header lines of the final response, lower-cased names. */
  headers: Record<string, string>;
  body: string;
}

/**
 * Sends `head` (request line and headers, no blank line), then each part of
 * `body` with a short pause between, and waits until the server closes the
 * connection or `waitMs` passes after the last write.
 */
export async function rawRequest(port: number, head: string, body: (string | Buffer)[] = [], waitMs = 500): Promise<RawExchange> {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  let text = '';
  let closed = false;
  socket.on('data', (d) => (text += d.toString('latin1')));
  const done = new Promise<void>((resolve) => socket.on('close', () => ((closed = true), resolve())));
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  socket.write(`${head}\r\n\r\n`);
  for (const part of body) {
    await new Promise((r) => setTimeout(r, 30));
    if (socket.destroyed) break;
    socket.write(part);
  }
  await Promise.race([done, new Promise((r) => setTimeout(r, waitMs))]);
  socket.destroy();
  const continued = text.startsWith('HTTP/1.1 100');
  const final = continued ? text.slice(text.indexOf('\r\n\r\n') + 4) : text;
  const [headPart = '', ...rest] = final.split('\r\n\r\n');
  const [statusLine = '', ...lines] = headPart.split('\r\n');
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { text, status: Number(statusLine.split(' ')[1] ?? 0), continued, closed, headers, body: rest.join('\r\n\r\n') };
}

/** Request headers for a JSON POST to /mcp. */
export function postHead(headers: Record<string, string>): string {
  const lines = Object.entries({ host: 'localhost', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers });
  return ['POST /mcp HTTP/1.1', ...lines.map(([k, v]) => `${k}: ${v}`)].join('\r\n');
}

export interface Http2Request {
  readonly headers?: Record<string, string | string[]>;
  readonly body?: string;
  /** Whether the body ends after `body`. Default: true. */
  readonly end?: boolean;
}

export interface Http2Exchange {
  readonly status: number;
  readonly headers: http2.IncomingHttpHeaders;
  readonly body: string;
  readonly continued: boolean;
}

/** Sends each request as a POST to /mcp, one after the other on one HTTP/2 session, and waits for its stream to close. */
export async function http2Request(port: number, requests: readonly Http2Request[]): Promise<Http2Exchange[]> {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  const answers: Http2Exchange[] = [];
  try {
    for (const { headers = {}, body = '', end = true } of requests) {
      const stream = session.request({ ':path': '/mcp', ':method': 'POST', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, { endStream: false });
      let continued = false;
      let received: http2.IncomingHttpHeaders = {};
      let text = '';
      stream.on('continue', () => (continued = true));
      stream.on('response', (response) => (received = response));
      stream.setEncoding('utf8').on('data', (chunk) => (text += chunk));
      stream.on('error', () => {});
      stream.write(body);
      if (end) stream.end();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the stream stayed open')), 3000);
        stream.on('close', () => (clearTimeout(timer), resolve()));
      });
      answers.push({ status: Number(received[':status']), headers: received, body: text, continued });
    }
    if (session.closed || session.destroyed) throw new Error('the session closed');
  } finally {
    session.destroy();
  }
  return answers;
}
