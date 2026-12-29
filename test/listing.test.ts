// Which tools a caller is shown, and the tenant argument, on made-up decisions.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { McpHostDecision } from '../src/index.ts';
import { ADMIN, caller, decision, fakeRunner, READ, startFakeHost, TENANT_A, TENANT_B, TENANT_C } from './support/fakes.ts';
import { ask, METADATA_URL } from './support/host.ts';

type Schema = { type: string; properties: Record<string, Record<string, unknown>>; required?: string[] };
type Tool = { name: string; description?: string; inputSchema: Schema; annotations: object };

const MODES = ['legacy', 'modern'] as const;

/** The tools listed for a decision, in both revisions, which have to agree. */
async function toolsOf(given: McpHostDecision): Promise<Tool[]> {
  const host = await startFakeHost(given);
  try {
    const [legacy, modern] = await Promise.all(MODES.map(async (mode) => (await ask(host.url, 'tools/list', {}, mode)).message.result!.tools as unknown as Tool[]));
    assert.deepEqual(legacy, modern);
    assert.deepEqual(host.failures, []);
    assert.equal(host.runner.executed.length, 0, 'listing runs nothing');
    return legacy!;
  } finally {
    await host.close();
  }
}

const namesOf = async (given: McpHostDecision) => (await toolsOf(given)).map(({ name }) => name);
const tenantOf = async (given: McpHostDecision) => (await toolsOf(given))[0]!.inputSchema.properties['tenant'];

const FOR_MEMBERS = ['items', 'item', 'whoami', 'echo', 'noTags', 'addShelf', 'addItem', 'removeItem', 'markSeen', 'addItemThenThrow'];

describe('the tools a caller is shown', () => {
  it('are those a role that counts for them allows, in the order of the schema', async () => {
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['MEMBER'])])), FOR_MEMBERS);
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['GUEST'])])), ['whoami', 'guestBook']);
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['CHAT'])])), ['whoami', 'digest']);
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['CHAT', 'GUEST'])])), ['whoami', 'digest', 'guestBook']);
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, [])])), []);
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['member', 'NOBODY'])])), []);
  });

  it('are never shown by a role that is not for chat, even where it counts', async () => {
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['ADMIN'], [READ, ADMIN])])), []);
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['ADMIN', 'GUEST'], [READ, ADMIN])])), ['whoami', 'guestBook']);
  });

  it('do not depend on scopes', async () => {
    assert.deepEqual(await namesOf(decision([caller(TENANT_A, ['MEMBER'], [])])), FOR_MEMBERS);
  });

  it('come from every tenant the caller is in, chosen or not', async () => {
    const callers = [caller(TENANT_A, []), caller(TENANT_B, ['CHAT']), caller(TENANT_C, ['GUEST'])];
    assert.deepEqual(await namesOf(decision(callers)), ['whoami', 'digest', 'guestBook']);
    assert.deepEqual(await namesOf(decision(callers, { chosen: false })), ['whoami', 'digest', 'guestBook']);
  });

  it('leave out a tenant the host refuses, such as one a Tenant-Id header rules out', async () => {
    const chosen = caller(TENANT_A, ['GUEST']);
    for (const outcome of ['badInput', 'notAllowed'] as const) {
      const given = decision([chosen, caller(TENANT_B)], { callerInTenant: async () => ({ ok: false, outcome, message: 'The header names another tenant.' }) });
      assert.deepEqual(await namesOf(given), ['whoami', 'guestBook']);
    }
  });

  it('are worked out anew each time', async () => {
    let roles = ['GUEST'];
    const host = await startFakeHost(() => decision([caller(TENANT_A, roles)]));
    try {
      const names = async () => (await ask(host.url, 'tools/list')).message.result!.tools!.map(({ name }) => name);
      assert.deepEqual(await names(), ['whoami', 'guestBook']);
      roles = ['CHAT'];
      assert.deepEqual(await names(), ['whoami', 'digest']);
    } finally {
      await host.close();
    }
  });
});

describe('a tool as listed', () => {
  it('has the hints of its operation, all three and no other', async () => {
    const tools = new Map((await toolsOf(decision())).map((tool) => [tool.name, tool]));
    const hints = (readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean) => ({ readOnlyHint, destructiveHint, idempotentHint });
    assert.deepEqual(tools.get('items')!.annotations, hints(true, false, true));
    assert.deepEqual(tools.get('addItem')!.annotations, hints(false, false, false));
    assert.deepEqual(tools.get('removeItem')!.annotations, hints(false, true, false));
    assert.deepEqual(tools.get('markSeen')!.annotations, hints(false, false, true));
    assert.equal(tools.get('items')!.description, 'Every item in the household.');
    assert.deepEqual(Object.keys(tools.get('items')!).sort(), ['annotations', 'description', 'inputSchema', 'name']);
  });

  it("writes out every argument, the runner's own included, with each scalar a string", async () => {
    const tools = new Map((await toolsOf(decision())).map((tool) => [tool.name, tool]));
    const { properties, required } = tools.get('echo')!.inputSchema;
    assert.deepEqual(required, ['id', 'most']);
    const ID = 'An ID: 26 Crockford base32 characters, such as "01jdq8m2k4t9v6x3c5b7n0p2r4".';
    const DECIMAL = 'A plain decimal number written as a string, with no exponent, such as "12.50".';
    const orNull = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
    assert.deepEqual(properties, {
      id: { type: 'string', description: `The item meant.\n\n${ID}` },
      plainId: orNull({ type: 'string', description: ID }),
      day: orNull({ type: 'string', format: 'date' }),
      at: orNull({ type: 'string', format: 'date-time' }),
      amount: orNull({ type: 'string', description: DECIMAL }),
      most: { type: 'string', description: `The most to pay.\n\n${DECIMAL}` },
      code: orNull({ type: 'string', description: 'The number under a barcode.' }),
      after: orNull({ type: 'string' }),
      kind: { ...orNull({ type: 'string', enum: ['BOOK', 'FILM'] }), default: 'BOOK' },
    });
    assert.ok('idempotencyKey' in tools.get('addItem')!.inputSchema.properties);
    assert.ok(!('idempotencyKey' in tools.get('markSeen')!.inputSchema.properties));
    const all = JSON.stringify([...tools.values()]);
    assert.ok(!all.includes('$ref') && !all.includes('x-form'));
  });
});

describe('the tenant argument', () => {
  it('is on no tool for a caller with one tenant that is chosen', async () => {
    for (const tool of await toolsOf(decision([caller()]))) assert.ok(!('tenant' in tool.inputSchema.properties), tool.name);
  });

  it('is on every tool for a caller with several, lists them in order, and says where a call runs without it', async () => {
    const tools = await toolsOf(decision([caller(TENANT_B), caller(TENANT_A)], { tenantNames: { [TENANT_A]: "Rook's House", [TENANT_B]: 'Hall 2' } }));
    for (const { inputSchema } of tools) {
      assert.deepEqual(inputSchema.properties['tenant'], {
        type: 'string',
        oneOf: [
          { const: TENANT_B, title: 'Hall 2' },
          { const: TENANT_A, title: "Rook's House" },
        ],
        description: `The ID of the tenant to run in, written as listed. Without it the call runs in ${TENANT_B}.`,
      });
      assert.ok(!(inputSchema.required ?? []).includes('tenant'));
    }
  });

  it('is there with even one tenant when none is chosen, and says that a call has to name one', async () => {
    assert.deepEqual(await tenantOf(decision([caller()], { chosen: false })), {
      type: 'string',
      oneOf: [{ const: TENANT_A }],
      description: 'The ID of the tenant to run in, written as listed. No tenant is chosen yet, so a call has to name one.',
    });
  });

  it('gives IDs in lower case', async () => {
    const upper = decision([caller(TENANT_A), caller(TENANT_B)]) as Extract<McpHostDecision, { ok: true }>;
    const listed = (await tenantOf({ ...upper, tenants: [TENANT_A.toUpperCase(), TENANT_B.toUpperCase()] }))!['oneOf'];
    assert.deepEqual(listed, [{ const: TENANT_A }, { const: TENANT_B }]);
  });

  it('gives a name only when it is one TenantNames lets a chat model read, and never in part', async () => {
    const shown = ['a', 'The Smiths', "O'Brien-Lee Jr.", '\u6771\u4eac', '\u0928\u093f\u0935\u093e\u0938', 'Caf\u00e9', '\u0661\u0662', '42', 'x'.repeat(40), '\u{20000}'.repeat(40), 'q\u0301', TENANT_A.slice(1), `8${TENANT_A.slice(1)}`, `${TENANT_A} .`];
    const hidden = [
      '', ' ', ' Hall', 'Hall ', 'x'.repeat(41), '\u{20000}'.repeat(41), 'Cafe\u0301', '\u0301a', "'\u0301", '1\u0301', 'a\u200bb', 'a\u00a0b', 'a\tb', 'a\nb', 'a,b', 'a:b', 'a_b', 'a/b', 'a"b', 'a\u2019b', '<b>', '\u{1f600}', '\u2167',
      '\u115f', '\u1160', '\u3164', '\uffa0', 'a\ufe0f', 'a\u034f', 'a\u202eb', 'a\u200db', '\ud800', 'a\u20dd',
      TENANT_C, TENANT_C.toUpperCase(), `0${'Z'.repeat(25)}`,
    ];
    for (const [names, isShown] of [[shown, true], [hidden, false]] as const) {
      const host = await startFakeHost(() => decision([caller(TENANT_A), caller(TENANT_B)], { tenantNames: { [TENANT_B]: current } }));
      let current = '';
      try {
        for (const name of names) {
          current = name;
          const { message, text } = await ask(host.url, 'tools/list');
          const { oneOf } = (message.result!.tools as unknown as Tool[])[0]!.inputSchema.properties['tenant'] as { oneOf: object[] };
          assert.deepEqual(oneOf, [{ const: TENANT_A }, { const: TENANT_B, ...(isShown ? { title: name } : {}) }], JSON.stringify(name));
          if (name === 'x'.repeat(40)) assert.equal(text.split(name).length - 1, (message.result!.tools as unknown[]).length, 'only as the title');
        }
      } finally {
        await host.close();
      }
    }
  });

  it('gives no name of an inherited property', async () => {
    const given = decision([caller('constructor'), caller('__proto__')], { tenantNames: {} });
    assert.deepEqual((await tenantOf(given))!['oneOf'], [{ const: 'constructor' }, { const: '__proto__' }]);
  });

  it('writes no name anywhere but that title', async () => {
    const name = 'Zanzibar Household';
    for (const chosen of [true, false]) {
      const host = await startFakeHost(decision([caller(), caller(TENANT_B)], { chosen, tenantNames: { [TENANT_A]: name, [TENANT_B]: name } }));
      try {
        for (const mode of MODES) {
          for (const [method, params] of [
            ['tools/call', { name: 'whoami', arguments: {} }],
            ['tools/call', { name: 'whoami', arguments: { tenant: name } }],
            ['tools/call', { name: 'whoami', arguments: { tenant: TENANT_B, nope: 1 } }],
            ['tools/call', { name: 'nope' }],
            ['server/discover', {}],
            ['initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } }],
          ] as const) {
            const answer = await ask(host.url, method, params, mode);
            assert.ok(!answer.text.includes(name) && ![...answer.headers.values()].join().includes(name));
          }
        }
      } finally {
        await host.close();
      }
    }
  });
});

describe('when the list cannot be made', () => {
  const both = [caller(), caller(TENANT_B)];

  it('answers the whole request as the refusal of a token that no longer holds', async () => {
    for (const mode of MODES) {
      const expired = await startFakeHost(decision(both, { callerInTenant: async () => ({ ok: false, outcome: 'unauthenticated', message: 'It has expired.' }) }));
      const failed = await startFakeHost(decision(both, { callerInTenant: async () => ({ ok: false, outcome: 'internal' }) }));
      try {
        const answer = await ask(expired.url, 'tools/list', {}, mode, { authorization: 'Bearer x' });
        assert.equal(answer.status, 401);
        assert.equal(answer.headers.get('www-authenticate'), `Bearer error="invalid_token", error_description="It has expired.", resource_metadata="${METADATA_URL}"`);
        assert.equal(answer.headers.get('connection'), 'close');
        assert.deepEqual(answer.message, { error: 'invalid_token', error_description: 'It has expired.' });
        const internal = await ask(failed.url, 'tools/list', {}, mode);
        assert.deepEqual([internal.status, internal.message], [500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Unexpected error.' } }]);
        assert.deepEqual([...expired.failures, ...failed.failures], [], 'the token check logs these');
      } finally {
        await expired.close();
        await failed.close();
      }
    }
  });

  it('answers a failure with a 500 and rejects with it', async () => {
    const thrown = new Error('secret detail');
    const runner = fakeRunner();
    const countedRoles = () => {
      throw thrown;
    };
    for (const mode of MODES) {
      for (const [given, options, expected] of [
        [decision(both, { callerInTenant: () => Promise.reject(thrown) }), {}, thrown],
        [decision(both, { callerInTenant: () => Promise.reject(undefined) }), {}, undefined],
        [decision(both), { runner: { ...runner, countedRoles } }, thrown],
      ] as const) {
        const host = await startFakeHost(given, options);
        try {
          const answer = await ask(host.url, 'tools/list', {}, mode);
          assert.deepEqual([answer.status, answer.message.error], [500, { code: -32603, message: 'Unexpected error.' }]);
          assert.equal(answer.headers.get('content-type'), 'application/json');
          assert.equal(answer.headers.get('cache-control'), 'no-store');
          assert.equal(host.failures.length, 1);
          assert.equal(host.failures[0], expected);
        } finally {
          await host.close();
        }
      }
    }
  });

  it('refuses a caller in another tenant than the one asked for', async () => {
    const host = await startFakeHost(decision(both, { callerInTenant: async () => ({ ok: true, caller: caller(TENANT_C), tenants: [TENANT_C] }) }));
    try {
      assert.equal((await ask(host.url, 'tools/list')).status, 500);
      assert.ok(host.failures[0] instanceof Error && !host.failures[0].message.includes(TENANT_C));
    } finally {
      await host.close();
    }
  });
});
