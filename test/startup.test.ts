// What the package exports, and what `createMcpSurface` refuses to start with.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type * as Contract from '../spec/api.d.ts';
import type * as Built from '../src/index.ts';
import * as exported from '../src/index.ts';
import { createMcpSurface } from '../src/index.ts';
import { decision, fakeRunner, shelfWith, startFakeHost } from './support/fakes.ts';
import { ask, METADATA_URL } from './support/host.ts';

/** Fails the typecheck unless each of the two can stand for the other. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Everything<T extends Record<keyof T, true>> = T;
export type AsTheContractSays = Everything<{
  createMcpSurface: Same<typeof Built.createMcpSurface, typeof Contract.createMcpSurface>;
  readSkills: Same<typeof Built.readSkills, typeof Contract.readSkills>;
  ServiceSkills: Same<Built.ServiceSkills, Contract.ServiceSkills>;
  ReadSkillsOptions: Same<Built.ReadSkillsOptions, Contract.ReadSkillsOptions>;
  answerMcpRefusal: Same<typeof Built.answerMcpRefusal, typeof Contract.answerMcpRefusal>;
  McpSurface: Same<Built.McpSurface, Contract.McpSurface>;
  McpSurfaceOptions: Same<Built.McpSurfaceOptions, Contract.McpSurfaceOptions>;
  McpChallengeSettings: Same<Built.McpChallengeSettings, Contract.McpChallengeSettings>;
  McpHostDecision: Same<Built.McpHostDecision, Contract.McpHostDecision>;
  CallerInTenant: Same<Built.CallerInTenant, Contract.CallerInTenant>;
}>;

const start = (options: Record<string, unknown> = {}) => createMcpSurface({ runner: fakeRunner(), resourceMetadataUrl: METADATA_URL, ...options } as never);

/** The lines of the TypeError that starting with `options` throws, the first aside. */
function problemsOf(options: Record<string, unknown>): string[] {
  try {
    start(options);
  } catch (error) {
    assert.ok(error instanceof TypeError, String(error));
    return error.message.split('\n').slice(1);
  }
  return [];
}

const runnerWith = (from: string, to: string) => ({ runner: fakeRunner(undefined, shelfWith(from, to)) });

describe('the package', () => {
  it('exports the three functions of its contract and nothing else', () => {
    assert.deepEqual(Object.keys(exported).sort(), ['answerMcpRefusal', 'createMcpSurface', 'readSkills']);
  });

  it('gives a surface with `handle` alone', () => {
    assert.deepEqual(Object.keys(start()), ['handle']);
  });
});

describe('what createMcpSurface refuses', () => {
  it('starts with the options its type says, and takes a limit of one byte', () => {
    for (const options of [{}, { maxRequestBodySize: 1 }, { maxRequestBodySize: undefined }, { resourceMetadataUrl: 'http://localhost:8080/.well-known/x' }]) {
      assert.deepEqual(problemsOf(options), []);
    }
  });

  it('refuses an option that is not as its type says', () => {
    const runner = fakeRunner();
    for (const wrong of [undefined, null, {}, { ...runner, execute: undefined }, { ...runner, countedRoles: undefined }, { ...runner, service: undefined }]) {
      assert.match(problemsOf({ runner: wrong }).join(), /^- runner must be/);
    }
    for (const wrong of [undefined, 7, '', '/x', 'shelf.example.test/x', 'ftp://shelf.example.test/x', 'https://', 'https://shelf.example.test/a b', 'https://shelf.example.test/"x', 'https://shelf.example.test/\u00e9', new URL(METADATA_URL)]) {
      assert.match(problemsOf({ resourceMetadataUrl: wrong }).join(), /^- resourceMetadataUrl must be/, String(wrong));
    }
    for (const wrong of [0, -1, 1.5, NaN, Infinity, '10', null]) assert.match(problemsOf({ maxRequestBodySize: wrong }).join(), /^- maxRequestBodySize must be/, String(wrong));
    assert.throws(() => createMcpSurface(undefined as never), TypeError);
  });

  it('names every problem, each on a line of its own', () => {
    assert.equal(problemsOf({ runner: undefined, resourceMetadataUrl: '', maxRequestBodySize: 0 }).length, 3);
    const definition = shelfWith('Adds a shelf.', 'Needs shelf:admin.');
    const runner = fakeRunner(undefined, { ...definition, schema: definition.schema.replace('Removes an item.', 'Needs shelf:admin too.') });
    const problems = problemsOf({ runner, maxRequestBodySize: 0 });
    assert.equal(problems.length, 3);
    assert.match(problems.join('\n'), /^- maxRequestBodySize.*\n- addShelf.*\n- removeItem/);
  });

  it('refuses a tool whose arguments contain themselves, and lets an operation that is no tool have them', () => {
    const nested = 'input Nested {\n  inner: Nested\n}\n\ntype Query {';
    const withNested = (name: string, roles: string) => {
      const definition = shelfWith('type Query {', nested);
      return { runner: fakeRunner(undefined, { ...definition, schema: definition.schema.replace('  digest: String!', `  ${name}(nested: Nested): String! @allow(roles: [${roles}])\n\n  digest: String!`) }) };
    };
    assert.match(problemsOf(withNested('deep', 'MEMBER')).join(), /^- deep's arguments can't be written out.*Nested contains itself/);
    assert.deepEqual(problemsOf(withNested('deep', 'ADMIN')), []);
  });

  it('refuses a service that names its admin scope anywhere a chat client reads, in any case of a to z', () => {
    for (const [from, to, named] of [
      ["Keeps a household's books", "SHELF:Admin keeps a household's books", "the service's description"],
      ['Every item in the household.', 'Sign in with shelf:admin.', 'items'],
      ['The most to pay.', 'Not with Shelf:ADMIN.', 'echo'],
      ['Something to watch.', 'Only shelf:admin adds one.', 'addItem'],
      ['The number under a barcode.', 'As shelf:admin says.', 'echo'],
      ['  title: String!\n  kind: Kind!\n  addedOn: Date!\n  price: Decimal\n}\n\ntype Query', '  """By shelf:admin."""\n  title: String!\n  kind: Kind!\n  addedOn: Date!\n  price: Decimal\n}\n\ntype Query', 'addItem'],
    ] as const) {
      const problems = problemsOf(runnerWith(from, to));
      assert.ok(problems.some((problem) => problem.startsWith(`- ${named}`) && problem.includes('admin scope')), `${to}: ${problems.join()}`);
    }
  });

  it('lets an operation that is no tool name the admin scope', () => {
    assert.deepEqual(problemsOf(runnerWith('Only admins may call it.', 'Needs shelf:admin.')), []);
  });

  it('refuses a tool named as the admin scope, which a runner of another kind could have', () => {
    const runner = fakeRunner();
    const service = { ...runner.service, scopes: { ...runner.service.scopes, admin: 'ADDSHELF' } };
    assert.match(problemsOf({ runner: { ...runner, service } }).join(), /^- addShelf's name/);
  });

  it('refuses a tool that needs any scope but the read and the write one', () => {
    const runner = fakeRunner();
    const service = { ...runner.service, operations: runner.service.operations.map((operation) => (operation.name === 'addShelf' ? { ...operation, scope: 'a" , realm="x' } : operation)) };
    assert.match(problemsOf({ runner: { ...runner, service } }).join(), /^- addShelf needs a scope that is neither/);
  });
});

describe('a service with no tools', () => {
  it('is set up all the same and lists none', async () => {
    const runner = fakeRunner();
    const operations = runner.service.operations.filter(({ name }) => name === 'adminReport');
    const host = await startFakeHost(decision(), { runner: { ...runner, service: { ...runner.service, operations } } });
    try {
      assert.deepEqual((await ask(host.url, 'tools/list')).message.result!.tools, []);
    } finally {
      await host.close();
    }
  });
});
