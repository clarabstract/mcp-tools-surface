// What a request is refused for before anything runs, and the form of every
// answer, in 2026-07-28 and in the revisions before it.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, decision, READ, startFakeHost, WRITE, type FakeHost } from './support/fakes.ts';
import { ask, CLIENT_HEADERS, MODERN, ORIGIN, rpc, send } from './support/host.ts';
import { http2Request, postHead, rawRequest } from './support/raw.ts';

const LIST = JSON.stringify(rpc('tools/list').body);
const CALL = JSON.stringify(rpc('tools/call', { name: 'whoami', arguments: {} }).body);
const MODES = ['legacy', 'modern'] as const;

let host: FakeHost;
before(async () => {
  host = await startFakeHost(decision(), { maxRequestBodySize: 2000 });
});
after(async () => {
  await host.close();
  assert.deepEqual(host.failures, [], 'no refusal is a failure');
});

/** A request whose body never comes, so that an answer shows none was waited for. */
const headOnly = (headers: Record<string, string>, extra = '', method = 'POST') =>
  rawRequest(host.port, postHead({ 'content-length': '50', expect: '100-continue', ...headers }).replace(/^POST/, method) + extra, [], 2000);

describe('what a request is refused for by its headers', () => {
  it('refuses each with its status and code, before any 100 Continue, and closes', async () => {
    for (const [name, headers, extra, method, status, code, sent] of [
      ['another origin', { origin: 'https://evil.example' }, '', 'POST', 403, -32003, {}],
      ['the origin null', { origin: 'null' }, '', 'POST', 403, -32003, {}],
      ['an empty origin', { origin: '' }, '', 'POST', 403, -32003, {}],
      ['its own origin with a slash', { origin: `${ORIGIN}/` }, '', 'POST', 403, -32003, {}],
      ['its own origin over http', { origin: ORIGIN.replace('https', 'http') }, '', 'POST', 403, -32003, {}],
      ['its own origin in upper case', { origin: ORIGIN.toUpperCase() }, '', 'POST', 403, -32003, {}],
      ['its own origin twice', { origin: ORIGIN }, `\r\nOrigin: ${ORIGIN}`, 'POST', 403, -32003, {}],
      ['its own origin, then another', { origin: ORIGIN }, '\r\norigin: https://evil.example', 'POST', 403, -32003, {}],
      ['GET', {}, '', 'GET', 405, -32602, { allow: 'POST' }],
      ['DELETE', {}, '', 'DELETE', 405, -32602, { allow: 'POST' }],
      ['OPTIONS', {}, '', 'OPTIONS', 405, -32602, { allow: 'POST' }],
      ['gzip', { 'content-encoding': 'gzip' }, '', 'POST', 415, -32602, { 'accept-encoding': 'identity' }],
      ['identity, then gzip', { 'content-encoding': 'identity' }, '\r\ncontent-encoding: gzip', 'POST', 415, -32602, { 'accept-encoding': 'identity' }],
      ['plain text', { 'content-type': 'text/plain' }, '', 'POST', 415, -32602, {}],
      ['a type that begins with JSON', { 'content-type': 'application/json-seq' }, '', 'POST', 415, -32602, {}],
      ['an empty type', { 'content-type': '' }, '', 'POST', 415, -32602, {}],
      ['two types', {}, '\r\ncontent-type: text/plain', 'POST', 415, -32602, {}],
      ['one accepted type', { accept: 'application/json' }, '', 'POST', 406, -32602, {}],
      ['the other accepted type', { accept: 'text/event-stream' }, '', 'POST', 406, -32602, {}],
      ['any type', { accept: '*/*' }, '', 'POST', 406, -32602, {}],
      ['any type of each', { accept: 'application/*, text/*' }, '', 'POST', 406, -32602, {}],
      ['a type inside a parameter', { accept: 'application/json;x="a, text/event-stream, b"' }, '', 'POST', 406, -32602, {}],
      ['an empty Accept', { accept: '' }, '', 'POST', 406, -32602, {}],
      ['a stated length over the limit', { 'content-length': '2001' }, '', 'POST', 413, -32602, {}],
    ] as const) {
      const answer = await headOnly(headers, extra, method);
      assert.equal(answer.status, status, name);
      const { jsonrpc, id, error } = JSON.parse(answer.body);
      assert.deepEqual({ jsonrpc, id, code: error.code }, { jsonrpc: '2.0', id: null, code }, name);
      assert.equal(answer.continued, false, name);
      assert.equal(answer.closed, true, name);
      assert.equal(answer.headers['content-type'], 'application/json', name);
      assert.equal(answer.headers['cache-control'], 'no-store', name);
      assert.equal(answer.headers['www-authenticate'], undefined, name);
      for (const [header, value] of Object.entries({ allow: undefined, 'accept-encoding': undefined, ...sent })) assert.equal(answer.headers[header], value, `${name}: ${header}`);
    }
  });

  it('refuses one with no Content-Type or no Accept, and a HEAD with no body', async () => {
    const head = (lines: string[]) => rawRequest(host.port, ['POST /mcp HTTP/1.1', 'host: x', 'content-length: 5', ...lines].join('\r\n'), [], 2000);
    assert.equal((await head([`accept: ${CLIENT_HEADERS.accept}`])).status, 415);
    assert.equal((await head(['content-type: application/json'])).status, 406);
    const answer = await headOnly({}, '', 'HEAD');
    assert.deepEqual([answer.status, answer.body, answer.headers['allow']], [405, '', 'POST']);
  });

  it('refuses a Transfer-Encoding but chunked', async () => {
    const answer = await rawRequest(host.port, postHead({ 'transfer-encoding': 'gzip, chunked' }), [], 2000);
    assert.equal(answer.status, 415);
    assert.equal(answer.headers['accept-encoding'], 'identity');
    assert.equal((await rawRequest(host.port, postHead({ 'transfer-encoding': 'Chunked' }), [`${LIST.length.toString(16)}\r\n${LIST}\r\n0\r\n\r\n`])).status, 200);
  });

  it('applies the first that fits, in the order of the contract', async () => {
    const wrong: Record<string, string> = { origin: 'https://evil.example', 'content-encoding': 'gzip', 'transfer-encoding': 'gzip, chunked', 'content-type': 'text/plain', accept: '*/*' };
    const statusWith = async (headers: Record<string, string>, method: string) => (await rawRequest(host.port, postHead(headers).replace(/^POST/, method), [], 2000)).status;
    assert.equal(await statusWith(wrong, 'PUT'), 403);
    delete wrong['origin'];
    assert.equal(await statusWith(wrong, 'PUT'), 405);
    const encoded = await rawRequest(host.port, postHead(wrong), [], 2000);
    assert.match(JSON.parse(encoded.body).error.message, /Content-Encoding/);
    delete wrong['content-encoding'];
    assert.match(JSON.parse((await rawRequest(host.port, postHead(wrong), [], 2000)).body).error.message, /Transfer-Encoding/);
    delete wrong['transfer-encoding'];
    wrong['content-length'] = '5000';
    assert.equal(await statusWith(wrong, 'POST'), 415);
    delete wrong['content-type'];
    assert.equal(await statusWith(wrong, 'POST'), 406);
    delete wrong['accept'];
    assert.equal(await statusWith(wrong, 'POST'), 413);
  });

  it('serves what is within the rules, in any letter case and with parameters', async () => {
    for (const headers of [
      { origin: ORIGIN },
      { 'content-encoding': 'Identity' },
      { 'content-type': 'Application/JSON; charset=utf-8' },
      { accept: 'TEXT/event-stream;q=0, application/JSON ; q=0' },
      { accept: 'text/html;x="a\\",b", text/event-stream,application/json;v="1,2"' },
    ] as Record<string, string>[]) {
      assert.equal((await send(host.url, LIST, headers)).status, 200, JSON.stringify(headers));
    }
    const twice = await rawRequest(host.port, `${postHead({ accept: 'application/json', 'content-length': String(LIST.length) })}\r\naccept: text/event-stream`, [LIST]);
    assert.equal(twice.status, 200);
  });

  it('sends 100 Continue once they pass, and then serves the body', async () => {
    const answer = await rawRequest(host.port, postHead({ 'content-length': String(LIST.length), expect: '100-continue' }), [LIST]);
    assert.equal(answer.continued, true);
    assert.equal(answer.status, 200);
  });
});

describe('what a request is refused for by its body', () => {
  it('refuses a body that passes the limit with no length stated, reads no more and closes', async () => {
    const answer = await rawRequest(host.port, postHead({ 'transfer-encoding': 'chunked' }), [`7d1\r\n${' '.repeat(2001)}\r\n`], 2000);
    assert.equal(answer.status, 413);
    assert.equal(JSON.parse(answer.body).error.code, -32602);
    assert.equal(answer.closed, true);
    assert.equal((await send(host.url, LIST.padEnd(2000))).status, 200);
    assert.equal((await send(host.url, LIST.padEnd(2001))).status, 413);
  });

  it('takes 1 MiB by default and no more, whatever the SDK would', async () => {
    const usual = await startFakeHost();
    const roomy = await startFakeHost(decision(), { maxRequestBodySize: 9 * 1024 * 1024 });
    try {
      assert.equal((await send(usual.url, LIST.padEnd(1048576))).status, 200);
      assert.equal((await rawRequest(usual.port, postHead({ 'content-length': '1048577' }))).status, 413);
      const padded = rpc('tools/list', { padding: 'x'.repeat(8 * 1024 * 1024) }).body;
      assert.equal((await send(roomy.url, padded)).status, 200);
    } finally {
      await usual.close();
      await roomy.close();
    }
  });

  it('refuses a batch in every revision, and runs none of it', async () => {
    host.runner.executed.length = 0;
    for (const version of [undefined, '2025-03-26', MODERN]) {
      for (const batch of [`[${CALL}]`, ` \n[${CALL},${CALL}]`, '[]']) {
        const answer = await send(host.url, batch, version ? { 'mcp-protocol-version': version } : {});
        assert.equal(answer.status, 400);
        assert.deepEqual([answer.message.id, answer.message.error!.code], [null, -32602]);
        assert.equal(answer.headers.get('content-type'), 'application/json');
      }
    }
    assert.equal(host.runner.executed.length, 0);
  });

  it('refuses a body that is not JSON in UTF-8 as a parse error', async () => {
    for (const body of ['', '{', 'nope', '[1,']) {
      const answer = await send(host.url, body);
      assert.deepEqual([answer.status, answer.message.error!.code, answer.message.id], [400, -32700, null], body);
    }
    const latin1 = Buffer.from(LIST.replace('tools/list', 'caf\u00e9'), 'latin1');
    assert.equal((await rawRequest(host.port, postHead({ 'content-length': String(latin1.length) }), [latin1])).status, 400);
  });

  it('refuses a body that is JSON and no message', async () => {
    for (const body of ['null', '7', '"tools/list"', '{}', '{"jsonrpc":"2.0"}']) {
      const answer = await send(host.url, body);
      assert.equal(answer.status, 400, body);
      assert.ok(answer.message.error, body);
      assert.equal(answer.headers.get('cache-control'), 'no-store');
    }
  });

  it('refuses an Mcp-Method or Mcp-Name unlike the body in every revision, with its id, and runs nothing', async () => {
    host.runner.executed.length = 0;
    for (const mode of MODES) {
      for (const id of [7, 'seven', null, { a: 1 }]) {
        const { headers, body } = rpc('tools/call', { name: 'whoami', arguments: {} }, mode, id);
        for (const unlike of [{ 'mcp-method': 'tools/list' }, { 'mcp-method': 'Tools/Call' }, { 'mcp-method': '' }, { 'mcp-name': 'items' }, { 'mcp-name': '=?base64?aXRlbXM=?=' }, { 'mcp-name': '=?base64?/w==?=' }] as Record<string, string>[]) {
          const answer = await send(host.url, body, { ...headers, ...unlike });
          assert.deepEqual([answer.status, answer.message.error!.code, answer.message.id], [400, -32020, typeof id === 'object' ? null : id], JSON.stringify([mode, id, unlike]));
          assert.equal(answer.headers.get('content-type'), 'application/json');
        }
      }
      const { headers, body } = rpc('tools/list', {}, mode);
      assert.equal((await send(host.url, body, { ...headers, 'mcp-name': 'whoami' })).message.error!.code, -32020);
    }
    const sentTwice = (name: string, value: string) => rawRequest(host.port, `${postHead({ 'content-length': String(CALL.length), [name]: value })}\r\n${name}: ${value}`, [CALL], 200);
    assert.equal(JSON.parse((await sentTwice('mcp-method', 'tools/call')).body).error.code, -32020);
    assert.equal(JSON.parse((await sentTwice('mcp-name', 'whoami')).body).error.code, -32020);
    assert.equal(host.runner.executed.length, 0);
  });

  it('refuses a 2026-07-28 request that lacks one of them the same way, and lets an older one', async () => {
    host.runner.executed.length = 0;
    const { headers, body } = rpc('tools/call', { name: 'whoami', arguments: {} }, 'modern', 'mine');
    for (const missing of ['mcp-method', 'mcp-name']) {
      const { [missing]: _, ...rest } = headers;
      const answer = await send(host.url, body, rest);
      assert.deepEqual([answer.status, answer.message.error!.code, answer.message.id], [400, -32020, 'mine'], missing);
    }
    assert.equal(host.runner.executed.length, 0);
    assert.equal((await send(host.url, CALL)).status, 200);
    assert.equal((await send(host.url, body, { ...headers, 'mcp-name': '=?base64?d2hvYW1p?=' })).status, 200);
  });

  it('decides what a request is by its body alone', async () => {
    const readOnly = await startFakeHost(decision([{ userId: 'u', tenantId: 't', roles: ['MEMBER'], scopes: [READ] }]));
    try {
      const { body } = rpc('tools/call', { name: 'addShelf', arguments: { name: 'x' } });
      assert.equal((await send(readOnly.url, body)).status, 403);
      assert.equal((await send(readOnly.url, body, { 'mcp-method': 'tools/list' })).status, 400);
      assert.equal(readOnly.runner.executed.length, 0);
    } finally {
      await readOnly.close();
    }
  });
});

describe('the form of an answer', () => {
  it('is one JSON object in 2026-07-28 and a stream of one event before it, never to be stored', async () => {
    for (const mode of MODES) {
      const type = mode === 'modern' ? 'application/json' : 'text/event-stream';
      for (const [method, params] of [['tools/list', {}], ['tools/call', { name: 'whoami', arguments: {} }], ['tools/call', { name: 'nope' }]] as const) {
        const answer = await ask(host.url, method, params, mode);
        assert.equal(answer.headers.get('content-type'), type);
        assert.equal(answer.headers.get('cache-control'), 'no-store');
        assert.equal(answer.headers.get('mcp-session-id'), null);
        assert.equal(answer.message.id, 1);
      }
    }
  });

  it('takes initialize for each older revision, and gives the server name, version, instructions and tools alone', async () => {
    for (const protocolVersion of ['2024-10-07', '2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const { message, headers } = await ask(host.url, 'initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      const result = message.result!;
      assert.equal(result['protocolVersion'], protocolVersion);
      assert.deepEqual(result['serverInfo'], { name: 'shelf', version: '1' });
      assert.deepEqual(result['capabilities'], { tools: {} });
      assert.match(String(result['instructions']), /^Keeps a household's books and films on shelves\./);
      assert.equal(headers.get('cache-control'), 'no-store');
      const listed = await send(host.url, LIST, { 'mcp-protocol-version': protocolVersion });
      assert.ok(listed.message.result!.tools!.length > 0, protocolVersion);
      assert.ok(!('ttlMs' in listed.message.result!) && !('cacheScope' in listed.message.result!));
    }
    assert.equal((await ask(host.url, 'server/discover')).message.error!.code, -32601);
  });

  it('marks the tool list and server/discover as private and stale at once in 2026-07-28', async () => {
    for (const method of ['tools/list', 'server/discover']) {
      const { status, message } = await ask(host.url, method, {}, 'modern');
      assert.equal(status, 200);
      assert.deepEqual([message.result!['cacheScope'], message.result!['ttlMs']], ['private', 0], method);
    }
  });

  it('refuses subscriptions/listen at once', async () => {
    const modern = await ask(host.url, 'subscriptions/listen', { notifications: {} }, 'modern');
    assert.deepEqual([modern.status, modern.message.error!.code, modern.headers.get('cache-control')], [200, -32603, 'no-store']);
    assert.equal((await ask(host.url, 'subscriptions/listen')).message.error!.code, -32601);
  });

  it('answers a notification with no body', async () => {
    const answer = await send(host.url, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.deepEqual([answer.status, answer.text, answer.headers.get('cache-control')], [202, '', 'no-store']);
  });

  it('leaves the connection open after a request it read whole', async () => {
    const request = `${postHead({ 'content-length': String(LIST.length) })}\r\n\r\n${LIST}`;
    const answer = await rawRequest(host.port, `${request}${request}`.replace(/\r\n\r\n$/, ''), [], 700);
    assert.equal(answer.text.match(/HTTP\/1\.1 200/g)?.length, 2);
  });

  it("never names the admin scope, even where MCP's own errors repeat what was sent", async () => {
    const texts: string[] = [];
    for (const mode of MODES) {
      for (const [method, params, headers] of [
        [ADMIN, {}, {}],
        ['tools/call', { name: ADMIN, arguments: {} }, {}],
        ['tools/call', { name: 'whoami', arguments: { [ADMIN]: ADMIN } }, {}],
        ['tools/call', { name: 'echo', arguments: { id: ADMIN, most: ADMIN, day: ADMIN, kind: ADMIN } }, {}],
        ['tools/call', { name: 'whoami', arguments: { tenant: { [ADMIN]: 1 } } }, {}],
        ['tools/list', {}, { 'mcp-protocol-version': ADMIN }],
        ['tools/list', {}, { 'mcp-method': ADMIN }],
        ['tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': ADMIN } }, {}],
      ] as const) {
        texts.push((await ask(host.url, method, params, mode, headers)).text);
      }
      const { headers, body } = rpc('tools/call', { name: ADMIN }, mode);
      texts.push((await send(host.url, body, { ...headers, 'mcp-name': '' })).text);
      delete headers['mcp-name'];
      texts.push((await send(host.url, body, headers)).text);
    }
    for (const text of texts) assert.ok(!text.toLowerCase().includes(ADMIN), text);
    assert.ok(texts.every((text) => /"(error|result)":/.test(text)));
  });
});

describe('over HTTP/2', () => {
  it('serves, refuses and limits as over HTTP/1.1, on one session', async () => {
    const h2 = await startFakeHost(decision(), { protocol: 'http2', maxRequestBodySize: 2000 });
    try {
      const answers = await http2Request(h2.port, [
        { body: LIST },
        { body: LIST, headers: { expect: '100-continue' } },
        { body: CALL, headers: { origin: ORIGIN } },
        { headers: { origin: 'https://evil.example', expect: '100-continue' }, end: false },
        { headers: { ':method': 'GET' }, end: false },
        { headers: { 'content-encoding': 'gzip' }, end: false },
        { headers: { accept: '*/*' }, end: false },
        { headers: { 'content-length': '2001' }, end: false },
        { body: ' '.repeat(2001), end: false },
        { body: `[${CALL}]` },
        { body: LIST },
      ]);
      assert.deepEqual(answers.map(({ status }) => status), [200, 200, 200, 403, 405, 415, 406, 413, 413, 400, 200]);
      assert.deepEqual(answers.map(({ continued }) => continued), [false, true, ...Array(9).fill(false)]);
      for (const { headers } of answers) assert.equal(headers['cache-control'], 'no-store');
      assert.equal(h2.runner.executed.length, 1);
      assert.deepEqual(h2.failures, []);
    } finally {
      await h2.close();
    }
  });
});

describe('scopes in a listing', () => {
  it('needs none', async () => {
    const none = await startFakeHost(decision([{ userId: 'u', tenantId: 't', roles: ['MEMBER'], scopes: [] }]));
    try {
      const names = (await ask(none.url, 'tools/list')).message.result!.tools!.map(({ name }) => name);
      assert.ok(names.includes('addShelf') && names.includes('items'));
      assert.equal((await ask(none.url, 'tools/call', { name: 'addShelf', arguments: { name: 'x' } })).headers.get('www-authenticate')!.includes(WRITE), true);
    } finally {
      await none.close();
    }
  });
});
