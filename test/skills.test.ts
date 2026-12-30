// Reading a service's skills, and serving them on made-up decisions.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { createMcpSurface, readSkills, type ServiceSkills } from '../src/index.ts';
import { ADMIN, caller, decision, fakeRunner, startFakeHost, TENANT_A, TENANT_B, type FakeHost } from './support/fakes.ts';
import { ask, METADATA_URL } from './support/host.ts';

type Files = Record<string, string | Uint8Array>;

let root: string;
let count = 0;
before(async () => void (root = await mkdtemp(join(tmpdir(), 'mcp-skills-'))));
after(() => rm(root, { recursive: true, force: true }));

const manifest = (name = 'shelf-help', more = '') => `---\nname: ${name}\ndescription: Helps with shelves.\n${more}---\n# Shelves\n`;

/** A skill's package, and the files its package.json is to name. */
interface TestSkill {
  readonly folder: string;
  readonly files: unknown;
  /** What its package.json has besides. */
  readonly more?: object;
}

/** Writes a skill's folder, each in a parent of its own, and names all of its files. */
async function skillFolder(files: Files = {}, name = 'shelf-help'): Promise<TestSkill> {
  const folder = join(root, String(count++), name);
  await mkdir(folder, { recursive: true });
  const all = { 'SKILL.md': manifest(name), ...files };
  for (const [path, content] of Object.entries(all)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  return { folder, files: Object.keys(all) };
}

/** The package's folder, with its package.json written if it can be. */
async function packed({ folder, files, more }: TestSkill): Promise<string> {
  await writeFile(join(folder, 'package.json'), JSON.stringify({ name: basename(folder), version: '1.0.0', files, ...more })).catch(() => {});
  return folder;
}
const read = async (...skills: TestSkill[]) => readSkills(await Promise.all(skills.map(packed)), { adminScope: ADMIN });

/** What the refusal of one skill says after its folder. */
async function problemOf(skill: TestSkill): Promise<string> {
  const { folder } = skill;
  let message = '';
  await assert.rejects(read(skill), (error: Error) => {
    assert.ok(!(error instanceof TypeError), String(error));
    message = error.message;
    return true;
  });
  const lines = message.split('\n').slice(1);
  assert.equal(lines.length, 1, message);
  assert.ok(lines[0]!.startsWith(`- ${folder}: `), message);
  return lines[0]!.slice(`- ${folder}: `.length);
}

describe('readSkills', () => {
  it('gives the names in the order given, and never changes', async () => {
    const skills = await read(await skillFolder({}, 'zebra'), await skillFolder({}, 'apple'));
    assert.deepEqual(skills.names, ['zebra', 'apple']);
    assert.ok(Object.isFrozen(skills) && Object.isFrozen(skills.names));
    assert.deepEqual((await read()).names, []);
  });

  it('refuses what is no list of absolute paths, and an admin scope that is no text', async () => {
    const folder = await packed(await skillFolder());
    for (const wrong of [undefined, null, folder, {}, [7], [folder, null], new Array(1), [''], [relative(process.cwd(), folder)], [{ folder, files: ['SKILL.md'] }]]) {
      await assert.rejects(readSkills(wrong as never, { adminScope: ADMIN }), TypeError, JSON.stringify(wrong));
    }
    for (const wrong of [undefined, null, {}, { adminScope: '' }, { adminScope: 7 }]) await assert.rejects(readSkills([folder], wrong as never), TypeError);
  });

  it('refuses a package.json that is missing or does not name the files', async () => {
    const skill = await skillFolder({ 'scripts/x.py': '' });
    await assert.rejects(readSkills([skill.folder], { adminScope: ADMIN }), /package\.json: it can't be read: ENOENT/);
    for (const [text, problem] of [['{"secret-word"', 'package.json: not JSON'], ['[]', 'package.json: not a JSON object'], ['null', 'package.json: not a JSON object']] as const) {
      await writeFile(join(skill.folder, 'package.json'), text);
      await assert.rejects(readSkills([skill.folder], { adminScope: ADMIN }), (error: Error) => error.message.endsWith(`: ${problem}`), text);
    }
    for (const files of [undefined, null, 'SKILL.md', { 0: 'SKILL.md' }, ['SKILL.md', 7]]) assert.match(await problemOf({ ...skill, files }), /its files are not a list/);
    for (const entry of ['scripts/', 'scripts/*', '*', '!README.md', './SKILL.md', '**/*.md']) assert.match(await problemOf({ ...skill, files: ['SKILL.md', entry] }), /each part of its path may have only/, entry);
    for (const name of [undefined, '', 7, '@own/', '@own/a/shelf-help', 'x/shelf-help', 'Shelf_Help/shelf-help', '?q#f/shelf-help', 'Shelf-Help']) assert.match(await problemOf({ ...skill, more: { name } }), /^package\.json: its name is not a skill's/, String(name));
  });

  it('takes the name of the package, without a scope, as the name of the skill', async () => {
    const { folder, files } = await skillFolder({}, 'some-checkout');
    await writeFile(join(folder, 'SKILL.md'), manifest('shelf-help'));
    for (const name of ['shelf-help', '@own/shelf-help']) assert.deepEqual((await read({ folder, files, more: { name } })).names, ['shelf-help']);
    for (const name of ['some-checkout', '@shelf-help/other']) assert.match(await problemOf({ folder, files, more: { name } }), /^SKILL\.md: /);
  });

  it('refuses a package that is more than files', async () => {
    const skill = await skillFolder();
    for (const field of ['bin', 'directories', 'main', 'exports', 'workspaces']) assert.match(await problemOf({ ...skill, more: { [field]: '' } }), new RegExp(`^package\\.json: it has ${field},`));
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
      for (const some of [{ x: '1' }, ['x'], true, 'x']) assert.match(await problemOf({ ...skill, more: { [field]: some } }), new RegExp(`^package\\.json: it has ${field},`));
      await read({ ...skill, more: { [field]: {} } });
    }
    for (const script of ['preinstall', 'install', 'postinstall', 'prepublish', 'prepare', 'prepack', 'build']) assert.match(await problemOf({ ...skill, more: { scripts: { test: 'x', [script]: 'x' } } }), new RegExp(`a script ${script},`));
    assert.match(await problemOf({ ...skill, more: { scripts: 'x' } }), /its scripts are not/);
    await read({ ...skill, more: { scripts: { test: 'x' }, description: 'x', license: 'MIT', type: 'module' } });
    assert.match(await problemOf(await skillFolder({ 'binding.gyp': '{}' })), /^binding\.gyp: npm would build it/);
  });

  it('serves package.json when it is named', async () => {
    const skill = await skillFolder();
    assert.deepEqual(await urisOf(await read({ ...skill, files: ['SKILL.md', 'package.json'] })), ['SKILL.md', 'package.json']);
  });

  it('neither checks nor takes a file that is not named, wherever it is', async () => {
    const { folder } = await skillFolder({ 'README.md': ADMIN, '.git/config': ADMIN, 'scripts/__pycache__/x.pyc': new Uint8Array([255]), 'scripts/a b.zip': ADMIN, 'scripts/x.py': '', 'LICENSE': ADMIN });
    assert.deepEqual(await urisOf(await read({ folder, files: ['SKILL.md'] })), ['SKILL.md']);
    assert.deepEqual(await urisOf(await read({ folder, files: ['scripts/x.py', 'SKILL.md'] })), ['SKILL.md', 'scripts/x.py']);
  });

  it('takes a file in any place it is named', async () => {
    const files = ['LICENSE.txt', 'SKILL.md', '__proto__', 'docs/deep/a.md', 'main.py'];
    assert.deepEqual(await urisOf(await read(await skillFolder({ 'main.py': 'x', 'docs/deep/a.md': 'x', 'LICENSE.txt': 'MIT', ['__proto__']: 'x' }))), files);
  });

  it('refuses a named file that is not there as named', async () => {
    const { folder } = await skillFolder({ 'scripts/x.py': '' });
    for (const path of ['scripts/y.py', 'Scripts/x.py', 'scripts/X.py', 'docs/a.md', 'SKILL.md/x']) assert.match(await problemOf({ folder, files: ['SKILL.md', path] }), new RegExp(`^${path}: there is no such file, spelled so$`));
    assert.equal(await problemOf({ folder, files: ['SKILL.md', 'scripts'] }), 'scripts: not a plain file');
  });

  it('refuses a file named twice, in another letter case too', async () => {
    const { folder } = await skillFolder({ 'scripts/x.py': '' });
    for (const again of ['scripts/x.py', 'scripts/X.py']) assert.match(await problemOf({ folder, files: ['SKILL.md', 'scripts/x.py', again] }), /named twice/);
  });

  it('refuses a path that leads elsewhere', async () => {
    const { folder } = await skillFolder({ 'scripts/x.py': '' });
    await writeFile(join(dirname(folder), 'secret'), 'x');
    for (const path of ['../secret', 'scripts/../SKILL.md', './SKILL.md', '/SKILL.md', join(folder, 'SKILL.md'), 'scripts\\x.py', 'scripts//x.py', 'scripts/', '']) assert.match(await problemOf({ folder, files: ['SKILL.md', path] }), /each part of its path may have only/, path);
  });

  it('refuses names that are not plain, and archives', async () => {
    for (const path of ['scripts/a b.md', 'scripts/.hidden', 'references/.git/config', 'assets/é.txt', 'scripts/a(1).md']) assert.match(await problemOf(await skillFolder({ [path]: 'x' })), /each part of its path may have only/, path);
    for (const path of ['assets/a.zip', 'scripts/deep/b.TGZ', 'assets/c.whl', 'references/d.tar', 'assets/e.gz', 'assets/f.7z', 'assets/g.jar']) assert.match(await problemOf(await skillFolder({ [path]: 'x' })), /archives are refused/, path);
  });

  it('refuses more than 512 files or 16 MiB, and takes exactly that', async () => {
    const files = (n: number): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [`references/${i}`, 'x']));
    await read(await skillFolder(files(511)));
    assert.match(await problemOf(await skillFolder(files(512))), /more than 512 files/);
    const rest = 16_777_216 - Buffer.byteLength(manifest());
    await read(await skillFolder({ 'assets/big': new Uint8Array(rest) }));
    assert.match(await problemOf(await skillFolder({ 'assets/big': new Uint8Array(rest + 1) })), /more than 16777216 bytes/);
  });

  it('refuses a file that is not UTF-8 outside the top assets', async () => {
    const bytes = new Uint8Array([0xff, 0xfe]);
    await read(await skillFolder({ 'assets/deep/x.png': bytes }));
    for (const path of ['scripts/x', 'references/assets/x', 'LICENSE', 'main.py']) assert.match(await problemOf(await skillFolder({ [path]: bytes })), /not text in UTF-8/, path);
  });

  it('refuses a skill without a SKILL.md, or one that is a folder or spelled otherwise', async () => {
    const empty = join(root, 'empty', 'shelf-help');
    await mkdir(empty, { recursive: true });
    assert.match(await problemOf({ folder: empty, files: [] }), /SKILL\.md is missing/);
    await writeFile(join(empty, 'skill.md'), manifest());
    assert.match(await problemOf({ folder: empty, files: ['skill.md'] }), /SKILL\.md is missing/);
    assert.match(await problemOf({ folder: empty, files: ['SKILL.md'] }), /SKILL\.md: there is no such file/);
    const folder = join(root, 'folder', 'shelf-help');
    await mkdir(join(folder, 'SKILL.md'), { recursive: true });
    assert.match(await problemOf({ folder, files: ['SKILL.md'] }), /SKILL\.md: not a plain file/);
  });

  it('refuses frontmatter that does not fit', async () => {
    for (const text of [
      '# No frontmatter\n',
      manifest('other-name'),
      manifest('shelf-help', 'name: shelf-help\n'),
      manifest('shelf-help', "compatibility: ''\n"),
      manifest('shelf-help', 'metadata:\n  version: 1.0\n'),
      '---\nname: shelf-help\n---\n',
      `---\nname: shelf-help\ndescription: ${'x'.repeat(1025)}\n---\n`,
    ]) {
      assert.match(await problemOf(await skillFolder({ 'SKILL.md': text })), /^SKILL\.md/, text.slice(0, 80));
    }
    assert.match(await problemOf(await skillFolder({}, 'a'.repeat(65))), /^SKILL\.md/);
    await read(await skillFolder({ 'SKILL.md': manifest('shelf-help', 'allowed-tools: Read\nother: yes\n') }));
  });

  it('refuses the admin scope in any text it takes, in any case, but not in other bytes', async () => {
    for (const path of ['scripts/x.py', 'references/x.md', 'assets/x.txt', 'LICENSE']) {
      const problem = await problemOf(await skillFolder({ [path]: `Ask for Shelf:ADMIN.` }));
      assert.ok(problem.startsWith(`${path}: `) && problem.includes('admin scope') && !problem.toLowerCase().includes(ADMIN), problem);
    }
    assert.match(await problemOf(await skillFolder({ 'SKILL.md': manifest('shelf-help', 'other: "shelf\\x3aadmin"\n') })), /admin scope/);
    const joined = await skillFolder({ 'SKILL.md': manifest('shelf-help'), 'scripts/x': '' });
    await assert.rejects(readSkills([await packed(joined)], { adminScope: 'Help/scripts' }), /admin scope/);
    await read(await skillFolder({ 'assets/x': Buffer.concat([Buffer.from([255]), Buffer.from(ADMIN)]) }));
  });

  it('refuses a folder that is missing or a file, and takes a package that is linked in, but no link in it', async (t) => {
    const files = ['SKILL.md'];
    assert.match(await problemOf({ folder: join(root, 'nowhere'), files }), /ENOENT/);
    const { folder } = await skillFolder();
    await assert.rejects(read({ folder: join(folder, 'SKILL.md'), files }), /package\.json: it can't be read/);
    const elsewhere = join(root, 'linked');
    await mkdir(elsewhere);
    // A junction needs no rights on Windows, and is a plain link elsewhere.
    await symlink(folder, join(elsewhere, 'shelf-help'), 'junction');
    assert.deepEqual((await read({ folder: join(elsewhere, 'shelf-help'), files })).names, ['shelf-help']);
    await symlink(dirname(folder), join(elsewhere, 'parent'), 'junction');
    assert.deepEqual((await read({ folder: join(elsewhere, 'parent', 'shelf-help'), files })).names, ['shelf-help']);
    for (const path of ['scripts', 'assets/inner']) {
      const linked = await skillFolder({ 'assets/x': 'x' });
      await symlink(folder, join(linked.folder, path), 'junction');
      for (const file of [path, `${path}/SKILL.md`]) assert.match(await problemOf({ folder: linked.folder, files: ['SKILL.md', file] }), /links are refused/);
      // One that isn't on the way to a named file is nothing to it.
      await read(linked);
    }
    const linked = await skillFolder();
    try {
      await symlink(join(folder, 'SKILL.md'), join(linked.folder, 'LICENSE'), 'file');
    } catch {
      return t.diagnostic('no right to make a link to a file here');
    }
    assert.match(await problemOf({ folder: linked.folder, files: ['SKILL.md', 'LICENSE'] }), /LICENSE: links are refused/);
  });

  it('names every skill that is not in order, a doubled name included', async () => {
    const folders = [await skillFolder({ 'scripts/a b': '' }), await skillFolder({}, 'fine'), await skillFolder({ 'SKILL.md': '' }, 'bad'), await skillFolder()];
    await assert.rejects(read(...folders), (error: Error) => {
      const lines = error.message.split('\n').slice(1);
      assert.equal(lines.length, 3);
      assert.ok(lines[0]!.includes(folders[0]!.folder) && lines[1]!.includes(folders[2]!.folder) && lines[2]!.includes(folders[3]!.folder));
      assert.match(lines[2]!, /another skill is named shelf-help/);
      return true;
    });
  });
});

/** The paths of a single skill's files, as its entry lists them. */
async function urisOf(skills: ServiceSkills): Promise<string[]> {
  const host = await startFakeHost(decision(), { skills });
  try {
    const { skills: listed } = (await ask(host.url, 'skills/list')).message.result as unknown as { skills: { resources: { uri: string }[] }[] };
    assert.equal(listed.length, 1);
    return listed[0]!.resources.map(({ uri }) => uri.replace(/^skill:\/\/[^/]+\//, ''));
  } finally {
    await host.close();
  }
}

const KEPT = { ttlMs: 3_600_000, cacheScope: 'private' };
const MODES = ['legacy', 'modern'] as const;
const METHODS = ['skills/list', 'skills/get', 'resources/read', 'resources/list', 'resources/templates/list'];

describe('serving skills', () => {
  const files: Files = {
    'SKILL.md': `\uFEFF${manifest('shelf-help', 'version: 1.0\nwhen: 2026-01-02\n')}`.slice(1),
    'references/b.md': '\uFEFFbom\r\nkept',
    'references/SKILL.md': 'not a skill',
    'references/A.MD': 'x',
    'scripts/run.py': 'print("é")',
    'assets/x.png': new Uint8Array([0x89, 0xff, 0]),
    'assets/x.svg': '<svg/>',
  };
  let host: FakeHost;
  before(async () => {
    const folders = [await skillFolder({}, 'zebra'), await skillFolder(files)];
    const skills = await read(...folders);
    // No request reads a file.
    await Promise.all(folders.map((folder) => rm(folder.folder, { recursive: true })));
    host = await startFakeHost(decision(), { skills });
  });
  after(() => host.close());

  const resultOf = async (method: string, params: Record<string, unknown>, mode: (typeof MODES)[number]) => {
    const reply = await ask(host.url, method, params, mode);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    const { _meta, resultType, ...result } = (reply.message.result ?? assert.fail(reply.text)) as Record<string, unknown>;
    return result;
  };

  it('lists each entry in order of name, in every revision', async () => {
    for (const mode of MODES) {
      const { skills, ...kept } = (await resultOf('skills/list', { cursor: 'nonsense' }, mode)) as { skills: { uri: string; frontmatter: object; resources: object[] }[] };
      assert.deepEqual(kept, KEPT);
      assert.deepEqual(skills.map(({ uri }) => uri), ['skill://shelf-help/SKILL.md', 'skill://zebra/SKILL.md']);
      assert.deepEqual(skills[0]!.frontmatter, { name: 'shelf-help', description: 'Helps with shelves.', version: 1, when: '2026-01-02' });
      const expected = Object.entries(files)
        .map(([path, content]) => ({ uri: `skill://shelf-help/${path}`, digest: `sha256:${createHash('sha256').update(content).digest('hex')}`, size: Buffer.byteLength(content) }))
        .sort((a, b) => (a.uri < b.uri ? -1 : 1));
      assert.deepEqual(skills[0]!.resources, expected);
      assert.deepEqual(await resultOf('skills/get', { uri: skills[0]!.uri }, mode), { skill: skills[0], ...KEPT });
    }
  });

  it('sends the exact bytes of each file', async () => {
    const types: Record<string, string> = { 'SKILL.md': 'text/markdown', 'references/b.md': 'text/markdown', 'references/SKILL.md': 'text/markdown', 'references/A.MD': 'text/plain', 'scripts/run.py': 'text/plain', 'assets/x.svg': 'text/plain', 'assets/x.png': 'application/octet-stream' };
    for (const mode of MODES) {
      for (const [path, content] of Object.entries(files)) {
        const uri = `skill://shelf-help/${path}`;
        const body = typeof content === 'string' ? { text: content } : { blob: Buffer.from(content).toString('base64') };
        assert.deepEqual(await resultOf('resources/read', { uri }, mode), { contents: [{ uri, mimeType: types[path], ...body }], ...KEPT });
      }
    }
  });

  it('has empty resource lists', async () => {
    for (const mode of MODES) {
      for (const params of [{}, { cursor: 'x' }, { cursor: 7 }]) {
        assert.deepEqual(await resultOf('resources/list', params, mode), { resources: [], ...KEPT });
        assert.deepEqual(await resultOf('resources/templates/list', params, mode), { resourceTemplates: [], ...KEPT });
      }
    }
  });

  it('refuses any other address with one message that does not repeat it', async () => {
    const messages = new Set<string>();
    const wrong = ['skill://shelf-help', 'skill://shelf-help/', 'SKILL://shelf-help/SKILL.md', 'skill://shelf-help/%53KILL.md', 'skill://shelf-help/references/../SKILL.md', 'skill://shelf-help/README.md', 'file:///etc/passwd', '__proto__', `skill://${ADMIN}/SKILL.md`, ''];
    for (const mode of MODES) {
      for (const [method, uris] of [['resources/read', wrong], ['skills/get', [...wrong, 'skill://shelf-help/scripts/run.py']]] as const) {
        for (const uri of uris) {
          const { error } = (await ask(host.url, method, { uri }, mode)).message;
          assert.equal(error?.code, -32602, `${mode} ${method} ${uri}`);
          assert.deepEqual(Object.keys(error!).sort(), ['code', 'message']);
          messages.add(error!.message);
        }
      }
    }
    assert.equal(messages.size, 1);
  });

  it('refuses an address that is missing or no text', async () => {
    for (const params of [{}, { uri: 7 }]) {
      for (const method of ['skills/get', 'resources/read']) {
        assert.equal((await ask(host.url, method, params)).message.error?.code, -32602, method);
        const modern = await ask(host.url, method, params, 'modern');
        assert.ok(modern.status < 500 && modern.message.error, modern.text);
      }
    }
  });

  it('says so in the capabilities', async () => {
    const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } };
    const wanted = { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } };
    assert.deepEqual((await ask(host.url, 'initialize', init)).message.result!['capabilities'], wanted);
    assert.deepEqual((await ask(host.url, 'server/discover', {}, 'modern')).message.result!['capabilities'], wanted);
  });

  it('is the same for every caller, and refused with the token', async () => {
    const skills = await read(await skillFolder());
    const answers = new Set<string>();
    for (const given of [decision([caller(TENANT_A, [], [])]), decision([caller(TENANT_A), caller(TENANT_B)], { chosen: false })]) {
      const other = await startFakeHost(given, { skills });
      answers.add((await ask(other.url, 'skills/list')).text);
      await other.close();
    }
    assert.equal(answers.size, 1);
    const refused = await startFakeHost({ ok: false, outcome: 'unauthenticated', message: 'No.' }, { skills });
    for (const method of METHODS) assert.equal((await ask(refused.url, method)).status, 401);
    await refused.close();
  });

  it('is absent without skills', async () => {
    for (const options of [{}, { skills: await read() }]) {
      const none = await startFakeHost(decision(), options);
      for (const mode of MODES) {
        for (const method of METHODS) assert.equal((await ask(none.url, method, { uri: 'skill://shelf-help/SKILL.md' }, mode)).message.error?.code, -32601, method);
      }
      assert.deepEqual((await ask(none.url, 'server/discover', {}, 'modern')).message.result!['capabilities'], { tools: {} });
      await none.close();
    }
  });
});

describe('the skills option', () => {
  const start = (skills: unknown) => createMcpSurface({ runner: fakeRunner(), resourceMetadataUrl: METADATA_URL, skills: skills as ServiceSkills });

  it('takes only what readSkills gave, for the same admin scope', async () => {
    const folder = await skillFolder();
    start(await read(folder));
    start(undefined);
    const skills = await read(folder);
    const path = await packed(folder);
    for (const wrong of [null, 'x', {}, { names: ['shelf-help'] }, { ...skills }, Object.create(skills), await readSkills([path], { adminScope: 'other:admin' }), await readSkills([], { adminScope: 'other:admin' })]) {
      assert.throws(() => start(wrong), (error: Error) => error instanceof TypeError && /\n- skills /.test(error.message));
    }
  });
});
