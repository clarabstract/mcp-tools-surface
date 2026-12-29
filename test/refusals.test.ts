// Refusals of the host's token check, written by `answerMcpRefusal` and by a
// surface given one as its decision: the same answer, over HTTP/1.1 and HTTP/2.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { answerMcpRefusal, createMcpSurface } from '../src/index.ts';
import { decision, fakeRunner, startFakeHost, TENANT_A, TENANT_B } from './support/fakes.ts';
import { METADATA_URL, startHost, type Host } from './support/host.ts';
import { http2Request, postHead, rawRequest } from './support/raw.ts';

type Refusal = Parameters<typeof answerMcpRefusal>[2];

const refused = (outcome: 'unauthenticated' | 'notAllowed' | 'badInput', message = 'No.'): Refusal => ({ ok: false, outcome, message });
const CHECK_FAILED: Refusal = { ok: false, outcome: 'internal' };
const NOT_NAMED: Refusal = { ok: false, outcome: 'tenantNotNamed', message: 'Name a tenant.', tenants: [TENANT_A, TENANT_B], tenantNames: { [TENANT_A]: 'Hall House' } };
const ANY_TOKEN = 'A valid bearer token is required.';

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', id: null, error: { code, message } });

const writers = {
  answerMcpRefusal: (refusal: () => Refusal) => startHost((req, res) => answerMcpRefusal(req, res, refusal(), { resourceMetadataUrl: METADATA_URL })),
  handle: (refusal: () => Refusal) => startFakeHost(refusal),
};

for (const [writer, start] of Object.entries(writers)) {
  describe(`a refusal through ${writer}`, () => {
    let host: Host;
    let refusal: Refusal;
    const post = (headers: Record<string, string> = {}, body: string[] = []) => rawRequest(host.port, postHead({ 'content-length': '10', ...headers }), body);
    before(async () => {
      host = await start(() => refusal);
    });
    after(async () => {
      await host.close();
      assert.deepEqual(host.failures, [], 'a refusal is no failure');
    });

    it('gives each kind its status and body, reads no body, sends no 100 Continue and closes', async () => {
      for (const [given, status, body] of [
        [refused('unauthenticated', 'It has expired.'), 401, { error: 'invalid_token', error_description: 'It has expired.' }],
        [refused('notAllowed', 'Not there.'), 403, rpcError(-32003, 'Not there.')],
        [refused('badInput', 'Malformed.'), 400, rpcError(-32602, 'Malformed.')],
        [CHECK_FAILED, 500, rpcError(-32603, 'Unexpected error.')],
      ] as const) {
        refusal = given;
        const answer = await post({ expect: '100-continue' });
        assert.equal(answer.status, status);
        assert.deepEqual(JSON.parse(answer.body), body);
        assert.equal(answer.continued, false);
        assert.equal(answer.closed, true);
        assert.equal(answer.headers['connection'], 'close');
        assert.equal(answer.headers['cache-control'], 'no-store');
        assert.equal(answer.headers['content-type'], 'application/json');
        assert.equal('www-authenticate' in answer.headers, status === 401);
      }
    });

    it('says in the challenge that a token is wrong only when one was sent, an empty one included, and never names a scope', async () => {
      refusal = refused('unauthenticated', 'It has expired.');
      const none = (await post()).headers['www-authenticate'];
      assert.equal(none, `Bearer resource_metadata="${METADATA_URL}"`);
      const filled = (await post({ authorization: 'Bearer secret-token' })).headers['www-authenticate'];
      assert.equal(filled, `Bearer error="invalid_token", error_description="It has expired.", resource_metadata="${METADATA_URL}"`);
      assert.equal((await post({ authorization: '' })).headers['www-authenticate'], filled);
    });

    it('answers the same whatever else the request says', async () => {
      refusal = refused('unauthenticated', 'It has expired.');
      const usual = await post();
      const strip = ({ headers: { date: _, ...headers }, status, body }: typeof usual) => ({ headers, status, body });
      for (const head of ['GET /other?x=1 HTTP/1.1\r\nhost: elsewhere\r\norigin: https://evil.example', 'DELETE /mcp HTTP/1.1\r\nhost: x', `${postHead({ 'content-type': 'text/plain', accept: '*/*', 'content-length': '99999999' })}`]) {
        assert.deepEqual(strip(await rawRequest(host.port, head)), strip(usual));
      }
    });

    it('gives a HEAD the headers and no body', async () => {
      refusal = refused('unauthenticated');
      const answer = await rawRequest(host.port, 'HEAD /mcp HTTP/1.1\r\nhost: x');
      assert.equal(answer.status, 401);
      assert.equal(answer.body, '');
      assert.ok(answer.headers['www-authenticate']);
      assert.equal(answer.closed, true);
    });

    it('puts a message that a header cannot hold into the body alone', async () => {
      for (const message of ['Say "please".', 'back\\slash', 'caf\u00e9', 'two\r\nx-injected: 1', 'tab\there', '\u{1f600}']) {
        refusal = refused('unauthenticated', message);
        const answer = await post({ authorization: 'Bearer x' });
        assert.match(answer.headers['www-authenticate']!, new RegExp(`error_description="${ANY_TOKEN}"`), message);
        assert.equal(JSON.parse(Buffer.from(answer.body, 'latin1').toString('utf8')).error_description, message);
        assert.ok(!('x-injected' in answer.headers));
      }
    });

    it('keeps the body of a 401 to 1 KiB', async () => {
      const room = 1024 - JSON.stringify({ error: 'invalid_token', error_description: '' }).length;
      for (const [message, kept] of [['x'.repeat(room), true], ['x'.repeat(room + 1), false], ['\u00e9'.repeat(room / 2 + 1), false], ['x'.repeat(100_000), false]] as const) {
        refusal = refused('unauthenticated', message);
        const answer = await post({ authorization: 'Bearer x' });
        assert.ok(answer.body.length <= 1024);
        assert.equal(JSON.parse(answer.body).error_description, kept ? message : ANY_TOKEN);
      }
    });

    it('runs nothing pipelined behind it', async () => {
      refusal = refused('notAllowed');
      const answer = await rawRequest(host.port, `${postHead({ 'content-length': '0' })}\r\n\r\n${postHead({ 'content-length': '0' })}`);
      assert.equal(answer.text.match(/HTTP\/1\.1 /g)?.length, 1);
    });
  });
}

describe('answerMcpRefusal', () => {
  it('answers a token with no tenant chosen as bad input, and lists no tenant', async () => {
    const host = await startHost((req, res) => answerMcpRefusal(req, res, NOT_NAMED, { resourceMetadataUrl: METADATA_URL }));
    try {
      const answer = await rawRequest(host.port, postHead({ 'content-length': '2' }));
      assert.equal(answer.status, 400);
      assert.deepEqual(JSON.parse(answer.body), rpcError(-32602, 'Name a tenant.'));
      assert.ok(![TENANT_A, TENANT_B, 'Hall House'].some((text) => answer.text.includes(text)));
    } finally {
      await host.close();
    }
  });

  it('rejects with a TypeError, and answers nothing, for what is no refusal or no settings', async () => {
    let given: [unknown, unknown] = [undefined, undefined];
    const host = await startHost(async (req, res) => {
      await answerMcpRefusal(req, res, given[0] as never, given[1] as never).catch((error: unknown) => {
        assert.equal(res.headersSent, false);
        (res as ServerResponse).writeHead(204).end();
        throw error;
      });
    });
    const settings = { resourceMetadataUrl: METADATA_URL };
    try {
      const wrong = [undefined, null, 'internal', {}, decision(), { ok: false }, { ok: true, outcome: 'internal' }, { ok: false, outcome: 'missingScope', message: 'x' }, { ok: false, outcome: 'badInput' }, { ok: false, outcome: 'tenantNotNamed', message: 'x' }].map((refusal) => [refusal, settings]);
      const unset = [undefined, null, {}, { resourceMetadataUrl: '/x' }, { resourceMetadataUrl: 'ftp://x' }].map((options) => [CHECK_FAILED, options]);
      for (const [refusal, options] of [...wrong, ...unset]) {
        given = [refusal, options];
        assert.equal((await fetch(host.url)).status, 204);
        assert.ok(host.failures.pop() instanceof TypeError, JSON.stringify(given));
      }
    } finally {
      await host.close();
    }
  });

  it('takes the header a host emptied as sent, whichever way it did', async () => {
    const host = await startHost((req, res) => {
      req.headers.authorization = '';
      if (req.url === '/cleared') req.rawHeaders.length = 0;
      if (req.url === '/deleted') delete req.headers.authorization;
      return answerMcpRefusal(req, res, refused('unauthenticated', 'It has expired.'), { resourceMetadataUrl: METADATA_URL });
    });
    try {
      for (const path of ['/mcp', '/cleared', '/deleted']) {
        const answer = await rawRequest(host.port, postHead({ authorization: 'Bearer secret-token' }).replace('/mcp', path));
        assert.match(answer.headers['www-authenticate']!, /error="invalid_token"/, path);
        assert.ok(!answer.text.includes('secret-token'));
      }
    } finally {
      await host.close();
    }
  });

  it('resolves for a request whose client went before its turn', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const host = await startHost(async (req, res) => {
      if (req.url === '/first') return held;
      return answerMcpRefusal(req, res, refused('notAllowed'), { resourceMetadataUrl: METADATA_URL });
    });
    try {
      await rawRequest(host.port, `GET /first HTTP/1.1\r\nhost: x\r\n\r\n${postHead({ 'content-length': '0' })}`, [], 100);
      await host.untilSettled(1);
      assert.deepEqual(host.failures, []);
    } finally {
      release();
      await host.close();
    }
  });
});

describe('a refusal over HTTP/2', () => {
  it('ends the stream and leaves the session, for each writer', async () => {
    const surface = createMcpSurface({ runner: fakeRunner(), resourceMetadataUrl: METADATA_URL });
    for (const serve of [
      (...[req, res]: Parameters<Parameters<typeof startHost>[0]>) => answerMcpRefusal(req, res, refused('unauthenticated'), { resourceMetadataUrl: METADATA_URL }),
      (...[req, res]: Parameters<Parameters<typeof startHost>[0]>) => surface.handle(req, res, refused('unauthenticated') as never),
    ]) {
      const host = await startHost(serve, 'http2');
      try {
        // The body never ends: only an answer that doesn't wait for it comes back.
        const answers = await http2Request(host.port, [{ headers: { expect: '100-continue' }, body: '{"jsonrpc"', end: false }, { headers: { ':method': 'HEAD' } }, { headers: { authorization: '' } }]);
        for (const answer of answers) {
          assert.equal(answer.status, 401);
          assert.equal(answer.continued, false);
          assert.equal(answer.headers['cache-control'], 'no-store');
        }
        assert.equal(JSON.parse(answers[0]!.body).error, 'invalid_token');
        assert.equal(answers[1]!.body, '');
        assert.match(String(answers[2]!.headers['www-authenticate']), /error="invalid_token"/);
        assert.deepEqual(host.failures, []);
      } finally {
        await host.close();
      }
    }
  });
});
