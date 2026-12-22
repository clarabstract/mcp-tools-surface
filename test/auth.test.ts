// The token check, the login and scope challenges, and the body limit, over
// raw sockets and through the SDK's own client.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { METADATA_URL, READ, WRITE, newWireId, parsed, startService, tenantA, type TestService } from './support/service.ts';
import { postHead, rawRequest } from './support/raw.ts';
import { ROLES } from './support/cluster.ts';

const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
const LOGIN_CHALLENGE = `Bearer resource_metadata="${METADATA_URL}", scope="${READ} ${WRITE}"`;

describe('the token check and the login challenge', () => {
  let service: TestService;
  before(async () => {
    service = await startService('auth');
  });
  after(async () => {
    await service.close();
  });

  it('answers a request without a token with a 401 whose challenge points at the login discovery document', async () => {
    const res = await fetch(service.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: LIST });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), LOGIN_CHALLENGE);
    assert.equal(res.headers.get('connection'), 'close');
    assert.deepEqual(await res.json(), { error: 'invalid_token', error_description: 'A bearer token is required in the Authorization header.' });
  });

  it('answers 401 the same way whatever the request names: any method, path query or tool', async () => {
    for (const method of ['GET', 'DELETE', 'PUT', 'OPTIONS']) {
      const res = await fetch(service.url, { method });
      assert.equal(res.status, 401, method);
      assert.equal(res.headers.get('www-authenticate'), LOGIN_CHALLENGE);
    }
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'no-such-tool', arguments: {} } });
    const res = await fetch(`${service.url}?x=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: call });
    assert.equal(res.status, 401);
  });

  it('refuses an invalid, expired, foreign or userless token with an invalid_token challenge', async () => {
    const other = await service.issuer.issueToken({ audience: 'https://elsewhere.example.test/mcp', userId: newWireId(), tenants: { [tenantA]: ['MEMBER'] } });
    const expired = await service.token({ expiresIn: -5 });
    const namespace = service.issuer.trustedIssuer.claims.namespace;
    const userless = await service.token({ claims: { [`${namespace}user_id`]: undefined } });
    for (const token of ['junk', other, expired, userless]) {
      const res = await fetch(service.url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: LIST });
      assert.equal(res.status, 401);
      const challenge = res.headers.get('www-authenticate')!;
      assert.match(challenge, /^Bearer error="invalid_token", error_description="[^"]+", resource_metadata="https:\/\/shelf\.example\.test\/\.well-known\/oauth-protected-resource\/mcp", scope="shelf:read shelf:write"$/);
    }
  });

  it('refuses a token that lists no tenant, a tenant header it does not list, and a malformed one, before any body', async () => {
    const noTenant = await service.token({ tenants: {}, defaultTenant: undefined });
    const valid = await service.token();
    for (const [token, extra, status] of [
      [noTenant, {}, 403],
      [valid, { 'tenant-id': newWireId() }, 403],
      [valid, { 'tenant-id': 'junk' }, 400],
    ] as const) {
      const ex = await rawRequest(service.port, postHead({ authorization: `Bearer ${token}`, 'content-length': '100000', ...extra }));
      assert.equal(ex.status, status);
      assert.ok(ex.closed, 'the connection is closed');
      const body = JSON.parse(ex.body) as { jsonrpc: string; id: null; error: { code: number; message: string } };
      assert.equal(body.jsonrpc, '2.0');
      assert.equal(body.id, null);
      assert.equal(body.error.code, status === 400 ? -32602 : -32003);
    }
  });

  it('answers a refusal at once, reads none of the body, and closes the connection', async () => {
    const started = Date.now();
    const ex = await rawRequest(service.port, postHead({ 'content-length': '1000000' }), [], 2000);
    assert.equal(ex.status, 401);
    assert.ok(ex.closed);
    assert.ok(Date.now() - started < 1500, 'answered without waiting for the body');
  });

  it('sends no 100 Continue to a caller without a valid token', async () => {
    const ex = await rawRequest(service.port, postHead({ 'content-length': '50', expect: '100-continue' }));
    assert.equal(ex.continued, false);
    assert.equal(ex.status, 401);
    assert.ok(ex.closed);
  });

  it('sends 100 Continue to a caller with a valid token, then serves the body', async () => {
    const token = await service.token();
    const ex = await rawRequest(service.port, postHead({ authorization: `Bearer ${token}`, 'content-length': String(LIST.length), expect: '100-continue' }), [LIST]);
    assert.equal(ex.continued, true);
    assert.equal(ex.status, 200);
  });

  it('keeps the body of a refusal without a valid token to 1 KiB, however long the token check\'s message', async () => {
    for (const message of ['x'.repeat(5000), 'é'.repeat(600), '"'.repeat(600)]) {
      const refused = async () => ({ ok: false, outcome: 'unauthenticated', message }) as const;
      const wordy = await service.serve({ tokenCheck: { authenticate: refused, authenticateInTenant: refused } });
      for (const headers of [{}, { authorization: 'Bearer x.y.z' }] as Record<string, string>[]) {
        const res = await fetch(wordy.url, { method: 'POST', headers, body: LIST });
        assert.equal(res.status, 401);
        const body = await res.text();
        assert.ok(Buffer.byteLength(body) <= 1024);
        assert.equal((JSON.parse(body) as { error: string }).error, 'invalid_token');
        assert.match(res.headers.get('www-authenticate')!, /^Bearer .*resource_metadata=/);
      }
    }
  });

  it('answers 500 with a masked body, and logs, when the token check fails', async () => {
    const failing = await service.serve({
      tokenCheck: {
        authenticate: async () => {
          throw new Error('keys exploded');
        },
        authenticateInTenant: async () => {
          throw new Error('keys exploded');
        },
      },
    });
    const res = await fetch(failing.url, { method: 'POST', headers: { authorization: 'Bearer x.y.z' }, body: LIST });
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.ok(!text.includes('exploded'));
    assert.match(text, /Unexpected error\./);
    assert.ok(service.logs.some((l) => JSON.stringify(l).includes('keys exploded')));
  });

  it("answers a tool call 500 or 401, not a tool error, when the check of the tenant it names can't vouch for the token", async () => {
    const token = await service.token();
    let executed = 0;
    const call = async (authenticateInTenant: TestService['tokenCheck']['authenticateInTenant'], era: Record<string, string>, meta: object) => {
      const server = await service.serve({
        tokenCheck: { authenticate: (headers) => service.tokenCheck.authenticate(headers), authenticateInTenant },
        runner: { service: service.runner.service, execute: (request) => (executed++, service.runner.execute(request)) },
      });
      return fetch(server.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...era },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: { tenant: tenantA }, ...meta } }),
      });
    };
    const modernMeta = {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    };
    for (const [era, meta] of [
      [{}, {}],
      [{ 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'whoami' }, modernMeta],
    ] as [Record<string, string>, object][]) {
      // Fails once, then would succeed: a second check within the request must not let the call run.
      let checks = 0;
      const failed = await call(
        async (headers, tenant) => {
          if (++checks === 1) throw new Error('keys exploded');
          return service.tokenCheck.authenticateInTenant(headers, tenant);
        },
        era,
        meta,
      );
      assert.equal(checks, 1, 'one check for the challenge and the call');
      assert.equal(failed.status, 500);
      assert.equal(failed.headers.get('www-authenticate'), null);
      assert.deepEqual(await failed.json(), { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Unexpected error.' } });
      const expired = await call(async () => ({ ok: false, outcome: 'unauthenticated', message: 'The bearer token has expired.' }), era, meta);
      assert.equal(expired.status, 401);
      assert.match(expired.headers.get('www-authenticate')!, /^Bearer error="invalid_token", .*resource_metadata=/);
      assert.deepEqual(await expired.json(), { error: 'invalid_token', error_description: 'The bearer token has expired.' });
      const wordy = await call(async () => ({ ok: false, outcome: 'unauthenticated', message: 'x'.repeat(5000) }), era, meta);
      assert.equal(wordy.status, 401);
      assert.ok(Buffer.byteLength(await wordy.text()) <= 1024);
    }
    assert.equal(executed, 0, 'nothing ran');
  });

  it('opens no subscription stream on the 2026-07-28 revision: subscriptions/listen is refused at once', async () => {
    const token = await service.token();
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const res = await fetch(service.url, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'subscriptions/listen',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'subscriptions/listen', params: { _meta: meta, notifications: { toolsListChanged: true } } }),
    });
    const body = (await res.json()) as { error?: { code: number; message: string } };
    assert.deepEqual(body.error, { code: -32603, message: 'Subscription limit reached' });
  });

  it('keeps no session: GET for a server stream is refused', async () => {
    const token = await service.token();
    const res = await fetch(service.url, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('mcp-session-id'), null);
  });
});

for (const mode of ['legacy', 'modern'] as const) {
  describe(`the scope challenge (${mode})`, () => {
    let service: TestService;
    before(async () => {
      service = await startService(`scope_${mode}`);
    });
    after(async () => {
      await service.close();
    });

    /** A client whose fetch keeps every response it sees. */
    async function recordingClient(scopes: string[]) {
      const seen: Response[] = [];
      const record: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        seen.push(res.clone());
        return res;
      };
      const client = await service.client(await service.token({ scopes }), { mode, fetch: record });
      return { client, seen };
    }

    it("challenges a mutation called without the write scope with a 403 naming it, and changes nothing", async () => {
      const { client, seen } = await recordingClient([READ]);
      // Listing tools and running a query need only the read scope.
      await client.listTools();
      assert.ok(Array.isArray(parsed(await client.callTool({ name: 'items', arguments: {} }))));
      await assert.rejects(client.callTool({ name: 'addShelf', arguments: { name: `Never ${mode}` } }));
      const challenged = seen.find((r) => r.status === 403)!;
      assert.ok(challenged, 'a 403 came back');
      assert.equal(
        challenged.headers.get('www-authenticate'),
        `Bearer error="insufficient_scope", error_description="This tool needs the ${WRITE} scope.", scope="${WRITE}", resource_metadata="${METADATA_URL}"`,
      );
      const superuser = service.db.connect(ROLES.superuser);
      const [row] = await superuser`select count(*)::int n from shelf where name = ${`Never ${mode}`}`;
      assert.equal(row!.n, 0);
    });

    it('challenges a query called without the read scope, whatever the roles, and counts a scope only by its exact name', async () => {
      for (const scopes of [[WRITE], ['Shelf:Read', 'shelf:read:all']]) {
        const { client, seen } = await recordingClient(scopes);
        await assert.rejects(client.callTool({ name: 'whoami', arguments: {} }));
        assert.match(seen.find((r) => r.status === 403)!.headers.get('www-authenticate')!, new RegExp(`scope="${READ}"`));
      }
    });

    it('challenges a call for a caller in several tenants with no default once the tenant argument picks the caller', async () => {
      const other = newWireId();
      const seen: Response[] = [];
      const record: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        seen.push(res.clone());
        return res;
      };
      const token = await service.token({ tenants: { [tenantA]: ['MEMBER'], [other]: ['MEMBER'] }, defaultTenant: undefined, scopes: [READ] });
      const client = await service.client(token, { mode, fetch: record });
      await assert.rejects(client.callTool({ name: 'addShelf', arguments: { name: 'x', tenant: other } }));
      assert.ok(seen.some((r) => r.status === 403));
    });
  });
}

describe('the body limit', () => {
  let service: TestService;
  let small: { port: number; url: string };
  let token: string;
  before(async () => {
    service = await startService('limits');
    small = await service.serve({ maxRequestBodySize: 1024 });
    token = await service.token();
  });
  after(async () => {
    await service.close();
  });

  it('refuses a stated length over the limit from the headers, with no 100 Continue, and closes', async () => {
    const ex = await rawRequest(small.port, postHead({ authorization: `Bearer ${token}`, 'content-length': '1025', expect: '100-continue' }));
    assert.equal(ex.continued, false);
    assert.equal(ex.status, 413);
    assert.ok(ex.closed);
  });

  it('refuses a chunked body once it passes the limit, and closes the connection', async () => {
    const chunk = (text: string) => `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
    const ex = await rawRequest(
      small.port,
      postHead({ authorization: `Bearer ${token}`, 'transfer-encoding': 'chunked' }),
      [chunk(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"x":"${'a'.repeat(700)}`), chunk('a'.repeat(700)), chunk('a'.repeat(700))],
      1500,
    );
    assert.ok(ex.closed, 'the connection is closed');
    assert.equal(ex.status, 413);
  });

  it('serves a body within the limit', async () => {
    const res = await fetch(small.url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: LIST });
    assert.equal(res.status, 200);
  });

  it('refuses a compressed body after the token check, before reading it, and serves one marked identity', async () => {
    for (const encoding of ['gzip', 'br', 'deflate', 'zstd', 'identity, gzip']) {
      const ex = await rawRequest(small.port, postHead({ authorization: `Bearer ${token}`, 'content-encoding': encoding, 'content-length': '100', expect: '100-continue' }));
      assert.equal(ex.status, 415, encoding);
      assert.equal(ex.continued, false);
      assert.ok(ex.closed);
      assert.equal(ex.headers['accept-encoding'], 'identity');
      assert.equal((JSON.parse(ex.body) as { error: { code: number } }).error.code, -32602);
    }
    const anonymous = await rawRequest(small.port, postHead({ 'content-encoding': 'gzip', 'content-length': '100' }));
    assert.equal(anonymous.status, 401, 'the token check comes first');
    const plain = await rawRequest(small.port, postHead({ authorization: `Bearer ${token}`, 'content-encoding': 'identity', 'content-length': String(LIST.length) }), [LIST]);
    assert.equal(plain.status, 200);
  });

  it('refuses a transfer coding other than chunked alone, which Node hands over still encoded', async () => {
    for (const coding of ['gzip, chunked', 'GZIP,chunked', 'deflate, chunked', 'identity, chunked']) {
      const ex = await rawRequest(small.port, postHead({ authorization: `Bearer ${token}`, 'transfer-encoding': coding, expect: '100-continue' }));
      assert.equal(ex.status, 415, coding);
      assert.equal(ex.continued, false);
      assert.ok(ex.closed);
    }
    const anonymous = await rawRequest(small.port, postHead({ 'transfer-encoding': 'gzip, chunked' }));
    assert.equal(anonymous.status, 401, 'the token check comes first');
    const chunked = await rawRequest(small.port, postHead({ authorization: `Bearer ${token}`, 'transfer-encoding': 'Chunked' }), [`${LIST.length.toString(16)}\r\n${LIST}\r\n0\r\n\r\n`]);
    assert.equal(chunked.status, 200);
  });

  it('is 1 MiB by default', async () => {
    const ex = await rawRequest(service.port, postHead({ authorization: `Bearer ${token}`, 'content-length': String(1024 * 1024 + 1) }));
    assert.equal(ex.status, 413);
  });

  it('does not log a caller that goes away before sending its whole body as a service error', async () => {
    const before = service.logs.length;
    await rawRequest(small.port, postHead({ authorization: `Bearer ${token}`, 'content-length': '500' }), ['{"jsonrpc":"2.0",'], 50);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(service.logs.slice(before).filter((l) => l.level === 'error'), []);
  });
});

describe('batches', () => {
  let service: TestService;
  before(async () => {
    service = await startService('batches');
  });
  after(async () => {
    await service.close();
  });

  const call = (id: number, name: string) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'addShelf', arguments: { name } } });

  it('refuses a JSON array of messages as bad input, in either era, and runs none of them', async () => {
    const token = await service.token();
    for (const [era, headers] of [
      ['legacy', {}],
      ['modern', { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' }],
    ] as const) {
      const res = await fetch(service.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify([call(1, `Batch ${era} 1`), call(2, `Batch ${era} 2`)]),
      });
      assert.equal(res.status, 400, era);
      const body = (await res.json()) as { id: null; error: { code: number; message: string } };
      assert.equal(body.error.code, -32602);
      assert.match(body.error.message, /one JSON-RPC message per request/);
    }
    const superuser = service.db.connect(ROLES.superuser);
    const [row] = await superuser`select count(*)::int n from shelf where name like 'Batch %'`;
    assert.equal(row!.n, 0);
  });
});

describe('origins, standard headers and caching', () => {
  let service: TestService;
  before(async () => {
    service = await startService('origins');
  });
  after(async () => {
    await service.close();
  });

  const META = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };

  /** A 2026-07-28 request, with the standard headers the body calls for unless `headers` replaces them. */
  async function modern(token: string, method: string, params: Record<string, unknown>, headers: Record<string, string> = {}) {
    const res = await fetch(service.url, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof params['name'] === 'string' ? { 'mcp-name': params['name'] } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } }),
    });
    const text = await res.text();
    const json = res.headers.get('content-type')?.includes('text/event-stream')
      ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data:')).at(-1)!.slice(5))
      : text
        ? JSON.parse(text)
        : undefined;
    return { status: res.status, json };
  }

  it("refuses a request from another origin with 403 and no challenge, after the token check, and serves the service's own", async () => {
    const token = await service.token();
    const ex = await rawRequest(service.port, postHead({ authorization: `Bearer ${token}`, origin: 'https://evil.example.test', 'content-length': '100000' }));
    assert.equal(ex.status, 403);
    assert.equal(ex.headers['www-authenticate'], undefined);
    assert.ok(ex.closed, 'refused before the body');
    assert.equal((JSON.parse(ex.body) as { error: { code: number } }).error.code, -32003);
    const anonymous = await rawRequest(service.port, postHead({ origin: 'https://evil.example.test', 'content-length': '10' }));
    assert.equal(anonymous.status, 401, 'the token check comes first');
    const own = await modern(token, 'tools/list', {}, { origin: 'https://shelf.example.test' });
    assert.equal(own.status, 200);
  });

  it('refuses an Mcp-Method or Mcp-Name header that disagrees with the body with 400, and runs nothing', async () => {
    const token = await service.token();
    const call = { name: 'addShelf', arguments: { name: 'Header mismatch' } };
    const wrongMethod = await modern(token, 'tools/call', call, { 'mcp-method': 'tools/list' });
    assert.equal(wrongMethod.status, 400);
    const wrongName = await modern(token, 'tools/call', call, { 'mcp-name': 'items' });
    assert.equal(wrongName.status, 400);
    // A legacy-era request that sends the header is held to it too.
    const legacy = await fetch(service.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-name': 'items' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: call }),
    });
    assert.equal(legacy.status, 400);
    for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
      const agrees = await modern(token, method, { taskId: 't1' }, { 'mcp-name': 't1' });
      assert.doesNotMatch(JSON.stringify(agrees.json), /Mcp-Name/, `${method}: a header that agrees isn't blamed`);
      const differs = await modern(token, method, { taskId: 't1' }, { 'mcp-name': 't2' });
      assert.equal(differs.status, 400, method);
      assert.match(JSON.stringify(differs.json), /Mcp-Name/);
    }
    const nameOnList = await modern(token, 'tools/list', {}, { 'mcp-name': 'items' });
    assert.equal(nameOnList.status, 400, 'a list names nothing for the header to mirror');
    const superuser = service.db.connect(ROLES.superuser);
    const [row] = await superuser`select count(*)::int n from shelf where name = 'Header mismatch'`;
    assert.equal(row!.n, 0);
    const right = await modern(token, 'tools/call', call);
    assert.equal(right.status, 200);
    assert.equal(right.json.result.isError, undefined);
  });

  it('marks the tool list and the discovery answer as the caller\'s alone', async () => {
    const token = await service.token();
    const list = await modern(token, 'tools/list', {});
    assert.equal(list.json.result.cacheScope, 'private');
    const discover = await modern(token, 'server/discover', {});
    assert.equal(discover.json.result.cacheScope, 'private');
  });

  it('refuses a POST whose body is not declared JSON from the headers, before reading it', async () => {
    const token = await service.token();
    const ex = await rawRequest(service.port, postHead({ authorization: `Bearer ${token}`, 'content-type': 'text/plain', 'content-length': '100000' }));
    assert.equal(ex.status, 415);
    assert.ok(ex.closed, 'refused before the body');
  });
});
