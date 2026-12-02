// HTTP over a raw socket, to see exactly what the server sends and when it
// closes the connection.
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
