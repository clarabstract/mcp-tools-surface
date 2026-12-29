// Calling a tool, step by step, and what becomes of a failure: on made-up
// decisions and a runner that runs nothing.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from '@modelcontextprotocol/server';
import { OUTCOME_CODES, type ExecuteResult } from 'graphql-command-runner';
import type { McpHostDecision } from '../src/index.ts';
import { ADMIN, caller, decision, NOT_LISTED, READ, startFakeHost, TENANT_A, TENANT_B, TENANT_C, WRITE, type FakeHost } from './support/fakes.ts';
import { ask, METADATA_URL, rpc, send, type Reply } from './support/host.ts';
import { http2Request, postHead, rawRequest } from './support/raw.ts';

const MODES = ['legacy', 'modern'] as const;
type Mode = (typeof MODES)[number];

/** Runs `check` in each revision, on a host of its own that is closed after. */
async function inEach(given: unknown, options: Parameters<typeof startFakeHost>[1], check: (call: (name: string, args?: unknown) => Promise<Reply>, host: FakeHost, mode: Mode) => Promise<void>) {
  for (const mode of MODES) {
    const host = await startFakeHost(given, options);
    try {
      await check((name, args) => ask(host.url, 'tools/call', { name, ...(args === undefined ? {} : { arguments: args }) }, mode), host, mode);
    } finally {
      await host.close();
    }
  }
}

function assertToolError(answer: Reply, text: string | RegExp) {
  assert.equal(answer.status, 200);
  const { isError, content } = answer.message.result!;
  assert.equal(isError, true);
  assert.equal(content!.length, 1);
  assert.equal(content![0]!.type, 'text');
  if (typeof text === 'string') assert.equal(content![0]!.text, text);
  else assert.match(content![0]!.text, text);
}

function assertChallenge(answer: Reply, scope: string) {
  assert.equal(answer.status, 403);
  assert.equal(answer.headers.get('content-type'), 'application/json');
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  const body = answer.message as unknown as { error: string; error_description: string };
  assert.deepEqual(Object.keys(body), ['error', 'error_description']);
  assert.equal(body.error, 'insufficient_scope');
  assert.equal(answer.headers.get('www-authenticate'), `Bearer error="insufficient_scope", error_description="${body.error_description}", scope="${scope}", resource_metadata="${METADATA_URL}"`);
}

const NO_SCOPES = caller(TENANT_A, ['MEMBER'], []);

describe('calling a tool', () => {
  it('answers a name that is no tool the same whether an operation has it or not, whatever else is wrong', async () => {
    await inEach(decision([NO_SCOPES], { chosen: false }), {}, async (call, host) => {
      const unknown = await call('nope', { tenant: 7 });
      assert.deepEqual([unknown.status, unknown.message.error!.code, unknown.headers.get('www-authenticate')], [200, -32602, null]);
      for (const name of ['adminReport', 'constructor', '__proto__', 'Items', '']) {
        assert.equal((await call(name, { tenant: 7 })).text, unknown.text, name);
      }
      assert.equal(host.runner.executed.length, 0);
    });
  });

  it('refuses a tenant that is no string, or that the host refuses, before it looks at scopes or arguments', async () => {
    await inEach(decision([NO_SCOPES]), {}, async (call, host) => {
      for (const tenant of [7, null, {}, [TENANT_A], true]) assertToolError(await call('addShelf', { tenant, nope: 1 }), /must be a tenant's ID/);
      assertToolError(await call('addShelf', { tenant: TENANT_B, nope: 1 }), NOT_LISTED);
      assert.equal(host.runner.executed.length, 0);
    });
    const message = 'Malformed: "x"\n\u00e9';
    await inEach(decision([NO_SCOPES], { callerInTenant: async () => ({ ok: false, outcome: 'badInput', message }) }), {}, async (call) => assertToolError(await call('addShelf', { tenant: '' }), message));
  });

  it('asks for a tenant when none is chosen and none is named, before it looks at scopes', async () => {
    await inEach(decision([NO_SCOPES], { chosen: false }), {}, async (call, host) => {
      assertToolError(await call('addShelf', { nope: 1 }), /name the one to run in/);
      assertToolError(await call('whoami'), /name the one to run in/);
      assertChallenge(await call('addShelf', { nope: 1, tenant: TENANT_A }), WRITE);
      assert.equal(host.runner.executed.length, 0);
    });
  });

  it('challenges for the scope the operation needs before it looks at the arguments, and runs nothing', async () => {
    await inEach(decision([caller(TENANT_A, ['MEMBER'], [READ, 'SHELF:WRITE', 'shelf:write '])]), {}, async (call, host) => {
      assertChallenge(await call('addShelf', { nope: 1 }), WRITE);
      assert.equal(host.runner.executed.length, 0);
      assert.equal((await call('whoami')).message.result!.isError, undefined);
    });
    await inEach(decision([caller(TENANT_A, ['MEMBER'], [WRITE, ADMIN])]), {}, async (call) => assertChallenge(await call('whoami'), READ));
  });

  it("takes the scopes of the caller in the tenant named, not of the one chosen", async () => {
    await inEach(decision([caller(TENANT_A), caller(TENANT_B, ['MEMBER'], [READ])]), {}, async (call) => {
      assertChallenge(await call('addShelf', { name: 'x', tenant: TENANT_B }), WRITE);
      assert.equal((await call('addShelf', { name: 'x' })).message.result!.isError, undefined);
    });
  });

  it('refuses arguments that do not fit the input schema, and runs nothing', async () => {
    await inEach(decision(), {}, async (call, host) => {
      const proto = JSON.parse('{"name":"x","__proto__":{"a":1}}');
      for (const args of [{}, { name: 7 }, { name: 'x', nope: 1 }, { name: null }, undefined, proto, { name: 'x', tenant: TENANT_A, Tenant: TENANT_A }]) {
        assertToolError(await call('addShelf', args), /don't fit the tool's input schema: ./);
      }
      assertToolError(await call('echo', { id: 'x', most: '1', day: '2026-02-30' }), /don't fit/);
      assertToolError(await call('echo', { id: 'x', most: '1', kind: 'book' }), /don't fit/);
      assert.equal(host.runner.executed.length, 0);
    });
  });

  it('says only the first thing wrong with the arguments, however many there are', async () => {
    const many = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, 1]));
    await inEach(decision(), {}, async (call) => {
      const answer = await call('whoami', many);
      assertToolError(answer, /don't fit/);
      assert.ok(answer.text.length < 1000, String(answer.text.length));
    });
  });

  it('runs the operation with its document, its arguments and the very caller it was given', async () => {
    const [inA, inB] = [caller(TENANT_A), Object.freeze(caller(TENANT_B))];
    await inEach(decision([inA, inB]), {}, async (call, host) => {
      const { responseDocument } = host.runner.service.operations.find(({ name }) => name === 'addShelf')!;
      await call('addShelf', { name: 'x', idempotencyKey: 'k' });
      await call('addShelf', { name: 'x', tenant: TENANT_B });
      await call('addShelf', { name: 'x', tenant: TENANT_B.toUpperCase() });
      await call('whoami');
      const [first, second, third, fourth] = host.runner.executed;
      assert.deepEqual({ ...first }, { document: responseDocument, operationName: 'addShelf', variables: { name: 'x', idempotencyKey: 'k' }, caller: inA });
      assert.equal(first!.caller, inA);
      assert.equal(second!.caller, inB);
      assert.equal(third!.caller, inB);
      assert.deepEqual(second!.variables, { name: 'x' });
      assert.deepEqual(fourth!.variables, {});
    });
  });

  it('gives a tenant to the host even when the tools do not list the argument', async () => {
    const asked: string[] = [];
    const only = caller();
    const given = decision([only], { callerInTenant: async (tenant) => (asked.push(tenant), { ok: true, caller: only, tenants: [TENANT_A] }) });
    await inEach(given, {}, async (call, host) => {
      asked.length = 0;
      await call('whoami', { tenant: TENANT_A.toUpperCase() });
      assert.deepEqual(asked, [TENANT_A.toUpperCase()]);
      assert.equal(host.runner.executed.length, 1);
    });
  });

  it('calls a tool the caller was not shown like any other', async () => {
    await inEach(decision([caller(TENANT_A, ['GUEST'])]), { execute: async () => ({ outcome: 'notAllowed', message: 'Not for you.' }) as unknown as ExecuteResult }, async (call, host) => {
      assertToolError(await call('addShelf', { name: 'x' }), 'Not for you.');
      assert.equal(host.runner.executed.length, 1);
    });
  });
});

describe('what the runner gives', () => {
  it('becomes one text block', async () => {
    const declared = { item: null, errors: [{ __typename: 'TitleTaken', message: 'Taken.' }] };
    const notFound = { __typename: 'NotFound', message: 'Nothing has that ID.' };
    let result: unknown;
    await inEach(decision(), { execute: async () => result as ExecuteResult }, async (call) => {
      for (const [given, text, isError] of [
        [{ outcome: 'ok', result: { a: ['\u00e9', null] } }, '{"a":["\u00e9",null]}', undefined],
        [{ outcome: 'ok', result: null }, 'null', undefined],
        [{ outcome: 'declaredError', result: declared, errors: declared.errors }, JSON.stringify(declared), true],
        [{ outcome: 'notFound', result: { id: null, errors: [notFound] }, errors: [notFound] }, JSON.stringify({ id: null, errors: [notFound] }), true],
        [{ outcome: 'notFound', result: null, errors: [notFound] }, JSON.stringify(notFound), true],
        ...['badInput', 'notAllowed', 'outdated', 'internal'].map((outcome) => [{ outcome, message: `It was ${outcome}, says shelf:admin.` }, `It was ${outcome}, says shelf:admin.`, true] as const),
      ] as const) {
        result = given;
        const answer = await call('whoami');
        assert.equal(answer.status, 200);
        assert.deepEqual(answer.message.result!.content, [{ type: 'text', text }]);
        assert.equal(answer.message.result!.isError, isError);
      }
    });
  });

  it('becomes the scope challenge for a missing scope, never a tool error', async () => {
    await inEach(decision(), { execute: async () => ({ outcome: 'missingScope', scope: WRITE, message: 'Say "please".' }) as unknown as ExecuteResult }, async (call, host) => {
      assertChallenge(await call('whoami'), WRITE);
      assert.deepEqual(host.failures, []);
    });
  });

  it('never becomes a challenge for the admin scope, or for text that is no scope of the service', async () => {
    for (const scope of [ADMIN, 'a\r\nx-evil: 1', 'a" , realm="x', undefined]) {
      await inEach(decision(), { execute: async () => ({ outcome: 'missingScope', scope, message: 'x' }) as unknown as ExecuteResult }, async (call, host) => {
        const answer = await call('whoami');
        assertToolError(answer, 'Unexpected error.');
        assert.ok(!answer.text.includes(ADMIN));
        assert.equal(host.failures.length, 1);
      });
    }
  });
});

describe('a call that takes long', () => {
  it('still gets a stream of one event and nothing else', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const execute = async () => {
      t.mock.timers.tick(60_000);
      return { outcome: 'ok', result: 1 } as unknown as ExecuteResult;
    };
    await inEach(decision(), { execute }, async (call, _, mode) => {
      const { text } = await call('whoami');
      assert.match(text, mode === 'legacy' ? /^event: message\ndata: \{.*\}\n\n$/ : /^\{.*\}$/);
    });
  });
});

describe('a call whose token no longer holds', () => {
  it('gets the refusal in place of everything, and runs nothing', async () => {
    for (const [refusal, status] of [
      [{ ok: false, outcome: 'unauthenticated', message: 'It has expired.' }, 401],
      [{ ok: false, outcome: 'internal' }, 500],
    ] as const) {
      await inEach(decision([caller()], { callerInTenant: async () => refusal }), {}, async (call, host, mode) => {
        const answer = await call('whoami', { tenant: TENANT_A });
        assert.equal(answer.status, status);
        assert.equal(answer.headers.get('connection'), 'close');
        assert.equal(answer.headers.get('content-type'), 'application/json');
        assert.equal(answer.headers.get('cache-control'), 'no-store');
        if (status === 401) assert.equal(answer.headers.get('www-authenticate'), `Bearer resource_metadata="${METADATA_URL}"`);
        else assert.deepEqual(answer.message, { jsonrpc: '2.0', id: null, error: { code: OUTCOME_CODES.internal.jsonrpc, message: 'Unexpected error.' } });
        const { headers, body } = rpc('tools/call', { name: 'whoami', arguments: { tenant: TENANT_A } }, mode);
        const sent = await send(host.url, body, { ...headers, authorization: 'Bearer x' });
        if (status === 401) assert.match(sent.headers.get('www-authenticate')!, /error="invalid_token", error_description="It has expired\."/);
        assert.equal(host.runner.executed.length, 0);
        assert.deepEqual(host.failures, []);
      });
    }
  });
});

describe('a failure', () => {
  const thrown = Object.assign(new Error('secret detail'), { code: 'X' });

  it('in a call is a tool error, and handle rejects with the very thing thrown', async () => {
    const execute = (error: unknown) => ({ execute: () => Promise.reject(error) });
    const throws = () => {
      throw thrown;
    };
    for (const [given, options, args, expected] of [
      [decision([caller()], { callerInTenant: () => Promise.reject(thrown) }), {}, { tenant: TENANT_A }, thrown],
      [decision([caller()], { callerInTenant: throws }), {}, { tenant: TENANT_A }, thrown],
      [decision([caller()], { callerInTenant: () => Promise.reject(undefined) }), {}, { tenant: TENANT_A }, undefined],
      [decision(), execute(thrown), {}, thrown],
      [decision(), execute('text'), {}, 'text'],
      [decision(), { execute: throws }, {}, thrown],
    ] as const) {
      await inEach(given, options, async (call, host) => {
        const answer = await call('whoami', args);
        assertToolError(answer, 'Unexpected error.');
        assert.ok(!answer.text.includes('secret'));
        assert.equal(host.failures.length, 1);
        assert.equal(host.failures[0], expected);
      });
    }
  });

  it('is a caller in another tenant, or anything that is no result of callerInTenant, and nothing runs', async () => {
    const good = { ok: true, caller: caller(), tenants: [TENANT_A] };
    for (const given of [
      { ...good, caller: caller(TENANT_B) },
      { ...good, caller: caller(TENANT_A.toUpperCase()) },
      { ...good, caller: caller(`${TENANT_A} `) },
      undefined, null, true, 'x', {}, caller(),
      { ok: true, tenants: [TENANT_A] },
      { ...good, ok: 1 },
      { ...good, tenants: undefined },
      { ...good, caller: { ...caller(), roles: undefined } },
      { ...good, caller: { ...caller(), scopes: `${READ} ${WRITE}` } },
      { ...good, caller: { ...caller(), userId: 7 } },
      { ok: false, outcome: 'tenantNotNamed', message: 'secret', tenants: [TENANT_C] },
      { ok: false, outcome: 'nope', message: 'secret' },
      { ok: false, outcome: 'badInput' },
    ]) {
      await inEach(decision([caller()], { callerInTenant: async () => given as never }), {}, async (call, host) => {
        assertToolError(await call('whoami', { tenant: TENANT_A }), 'Unexpected error.');
        assert.equal(host.runner.executed.length, 0);
        assert.equal(host.failures.length, 1);
        const [failure] = host.failures as [Error];
        assert.ok(failure instanceof Error);
        assert.ok(![TENANT_A, TENANT_B, TENANT_C, 'secret'].some((text) => failure.message.includes(text)));
      });
    }
  });

  it('is a decision that is none, answered from the headers with a TypeError that tells nothing of it', async () => {
    const good = decision() as Extract<McpHostDecision, { ok: true }>;
    const throwing = Object.defineProperty({ ...good }, 'caller', { get: () => assert.fail('secret') });
    for (const given of [
      undefined, null, true, 'secret', {}, [], { ...good, callerInTenant: undefined }, { ...good, ok: 'true' }, { ...good, caller: undefined }, { ...good, caller: { ...good.caller, tenantId: undefined } }, { ...good, caller: { ...good.caller, roles: 'MEMBER' } },
      { ...good, tenants: undefined }, { ...good, tenants: [7] }, { ...good, tenantNames: { [TENANT_A]: 7 } }, throwing,
      { ok: false, outcome: 'secret', message: 'secret' }, { ok: false, outcome: 'unauthenticated' }, { ok: false, outcome: 'tenantNotNamed', message: 'secret', tenants: [] },
    ]) {
      const host = await startFakeHost(() => given);
      try {
        // No body follows, and even another origin comes second to this.
        const answer = await rawRequest(host.port, postHead({ 'content-length': '50', expect: '100-continue', origin: 'https://evil.example' }), [], 2000);
        assert.deepEqual([answer.status, answer.continued, answer.closed], [500, false, true]);
        assert.deepEqual(JSON.parse(answer.body), { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Unexpected error.' } });
        assert.equal(answer.headers['cache-control'], 'no-store');
        assert.equal(host.failures.length, 1);
        assert.ok(host.failures[0] instanceof TypeError && !host.failures[0].message.includes('secret'));
      } finally {
        await host.close();
      }
    }
  });

  it("of the SDK's own is a 500 in our words, and handle rejects with it", async (t) => {
    t.mock.method(Server.prototype, 'setRequestHandler', () => {
      throw thrown;
    });
    for (const mode of MODES) {
      const host = await startFakeHost();
      try {
        const answer = await ask(host.url, 'tools/list', {}, mode);
        assert.deepEqual([answer.status, answer.message], [500, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Unexpected error.' } }]);
        assert.deepEqual([host.failures.length, host.failures[0]], [1, thrown]);
      } finally {
        await host.close();
      }
    }
  });

  it('is never logged here', async (t) => {
    const written: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) t.mock.method(console, method, (...args: unknown[]) => void written.push(args));
    const warned: unknown[] = [];
    const onWarning = (warning: unknown) => warned.push(warning);
    process.on('warning', onWarning);
    await inEach(decision([caller()], { callerInTenant: () => Promise.reject(thrown) }), {}, async (call, host, mode) => {
      await call('whoami', { tenant: TENANT_A });
      await call('nope');
      await ask(host.url, 'subscriptions/listen', {}, mode);
      await ask(host.url, 'nope', {}, mode);
      await send(host.url, '{');
      await send(host.url, '{}');
    });
    process.off('warning', onWarning);
    assert.deepEqual([written, warned], [[], []]);
  });
});

describe('a client that goes away', () => {
  it('is no failure, whenever it goes', async () => {
    let started = () => {};
    let release = () => {};
    for (const protocol of ['http1', 'http2'] as const) {
      const running = new Promise<void>((resolve) => (started = resolve));
      const held = new Promise<void>((resolve) => (release = resolve));
      const host = await startFakeHost(decision(), {
        protocol,
        execute: async () => {
          started();
          await held;
          return { outcome: 'ok', result: 1 } as unknown as ExecuteResult;
        },
      });
      const body = JSON.stringify(rpc('tools/call', { name: 'whoami' }).body);
      try {
        if (protocol === 'http1') {
          // In the middle of its body, then while its call runs, with another waiting behind it.
          await rawRequest(host.port, postHead({ 'content-length': '500' }), ['{'], 50);
          await host.untilSettled(1);
          const request = `${postHead({ 'content-length': String(body.length) })}\r\n\r\n${body}`;
          await rawRequest(host.port, `${request}${postHead({ 'content-length': '0' })}`, [], 100);
        } else {
          await assert.rejects(http2Request(host.port, [{ body }]), /stayed open/);
        }
        await running;
        release();
        await host.untilSettled(protocol === 'http1' ? 3 : 1);
        assert.deepEqual(host.failures, []);
        assert.equal(host.runner.executed.length, 1);
      } finally {
        await host.close();
      }
    }
  });
});

describe('requests at once', () => {
  it('keep to their own caller, tenants, answer and failure', async () => {
    let turn = 0;
    const ids = Array.from({ length: 24 }, (_, i) => `01jdq8m2k4t9v6x3c5b7n0p1${String(i).padStart(2, '0')}`);
    const wait = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
    // Every request is someone else, told apart by the order the host was asked in, which each answer shows.
    const host = await startFakeHost(
      () => {
        const n = turn++ % ids.length;
        const own = caller(ids[n]!, [n % 2 ? 'MEMBER' : 'GUEST'], n % 3 ? [READ] : []);
        return decision([own, caller(TENANT_B)], {
          tenantNames: { [ids[n]!]: `House ${n}` },
          callerInTenant: async () => {
            await wait();
            return n % 4 === 1 ? { ok: false, outcome: 'unauthenticated', message: `Expired ${n}.` } : { ok: false, outcome: 'notAllowed', message: 'x' };
          },
        });
      },
      {
        execute: async ({ caller: { tenantId } }) => {
          await wait();
          if (ids.indexOf(tenantId) % 5 === 0) throw new Error(tenantId);
          return { outcome: 'ok', result: tenantId } as unknown as ExecuteResult;
        },
      },
    );
    try {
      const calls = await Promise.all(ids.map(() => ask(host.url, 'tools/call', { name: 'whoami' })));
      const ran = calls.filter(({ status, message }) => status === 200 && !message.result!.isError).map(({ message }) => JSON.parse(message.result!.content![0]!.text));
      const expected = ids.filter((_, n) => n % 3 && n % 5);
      assert.deepEqual(ran.sort(), expected);
      assert.equal(calls.filter(({ status }) => status === 403).length, 8);
      assert.deepEqual(host.failures.map((error) => (error as Error).message).sort(), ids.filter((_, n) => n % 3 && n % 5 === 0));

      turn = 0;
      const lists = await Promise.all(ids.map((_, i) => ask(host.url, 'tools/list', {}, i % 2 ? 'modern' : 'legacy')));
      const expired = lists.filter(({ status }) => status === 401).map(({ text }) => Number(/Expired (\d+)/.exec(text)![1]));
      assert.deepEqual(expired.sort((a, b) => a - b), [1, 5, 9, 13, 17, 21]);
      const seen = lists.filter(({ status }) => status === 200).map(({ message, text }) => {
        const named = [...new Set([...text.matchAll(/House (\d+)/g)].map(([, n]) => Number(n)))];
        assert.equal(named.length, 1);
        assert.ok(text.includes(ids[named[0]!]!));
        assert.equal(message.result!.tools!.some(({ name }) => name === 'addShelf'), named[0]! % 2 === 1);
        return named[0]!;
      });
      assert.equal(new Set(seen).size, 18);
    } finally {
      await host.close();
    }
  });
});
