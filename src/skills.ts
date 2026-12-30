// The service's skills: read and checked once, then served from memory alone.
import type { Dirent } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { ProtocolError, ProtocolErrorCode, type Server, type StandardSchemaV1 } from '@modelcontextprotocol/server';
import { SKILL_LIMITS, SKILLS_EXTENSION_ID, SKILLS_GET_METHOD, SKILLS_LIST_METHOD, SkillCatalogError, skillEntry, type Skill } from '@modelcontextprotocol/server/ext/skills';
import { lowerAscii } from './decision.ts';
import type { ReadSkillsOptions, ServiceSkills } from './types.ts';

const MANIFEST = 'SKILL.md';
const PACKAGE = 'package.json';
const PLAIN_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
/** What a skill's package.json may not have: its package holds files and nothing else. */
const FIELDS = ['bin', 'directories', 'main', 'exports', 'workspaces'];
const DEPENDENCIES = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies'];
/** Those npm runs on installing a package from git, and those for which it first installs what the package needs. */
const SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepublish', 'prepare', 'prepack', 'build'];
/** A package's name, and in it the skill's: all but the scope, with no other slash. */
const PACKAGE_NAME = /^(?:@[^/]+\/)?([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const ARCHIVE = /\.(zip|tar|gz|tgz|7z|jar|whl)$/i;

/** One file as `resources/read` sends it. */
type Contents = { readonly uri: string; readonly mimeType: string } & ({ readonly text: string } | { readonly blob: string });

interface Skills {
  readonly adminScope: string;
  /** In order of name. */
  readonly entries: readonly Skill[];
  readonly entriesByUri: ReadonlyMap<string, Skill>;
  readonly files: ReadonlyMap<string, Contents>;
}

/** What each `ServiceSkills` holds. Being in here is also what shows that `readSkills` made it. */
const made = new WeakMap<object, Skills>();

/** `text` without anything that could end or hide a line. */
const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);

/** The text these bytes are, a byte order mark included, or undefined when they aren't UTF-8. */
function textOf(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const reasonOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? String(error);

/** Finds what keeps each named file from being taken. Only the folders on the way to one are looked into. */
async function checkPaths(folder: string, files: readonly string[], problems: string[]): Promise<void> {
  const listed = new Map<string, Promise<readonly Dirent[]>>();
  const entriesIn = (path: string) => {
    const known = listed.get(path) ?? readdir(join(folder, path), { withFileTypes: true });
    listed.set(path, known);
    return known;
  };
  const taken = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    if (!parts.every((part) => PLAIN_NAME.test(part))) {
      problems.push(`${file}: each part of its path may have only a to z, A to Z, 0 to 9, "-", "_" and ".", and may not begin with a dot`);
      continue;
    }
    if (taken.has(file.toLowerCase())) problems.push(`${file}: it is named twice, or only its letter case differs from another's`);
    taken.add(file.toLowerCase());
    if (ARCHIVE.test(file)) problems.push(`${file}: archives are refused`);
    if (file.toLowerCase() === 'binding.gyp') problems.push(`${file}: npm would build it when it installs the package`);
    let path = '';
    for (const [i, part] of parts.entries()) {
      // By listing, since Windows would find it in another letter case too.
      const entry = (await entriesIn(path)).find(({ name }) => name === part);
      const isLast = i === parts.length - 1;
      if (entry?.isSymbolicLink()) problems.push(`${file}: links are refused`);
      else if (!entry || (!isLast && !entry.isDirectory())) problems.push(`${file}: there is no such file, spelled so`);
      else if (isLast && !entry.isFile()) problems.push(`${file}: not a plain file`);
      else {
        path += `${part}/`;
        continue;
      }
      break;
    }
  }
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown) => typeof value === 'object' && value !== null && Object.keys(value).length === 0;

/** The skill's name and files as its package.json has them, or undefined when `problems` got something. */
async function readPackage(folder: string, problems: string[]): Promise<{ name: string; paths: string[] } | undefined> {
  const wrong = (what: string) => void problems.push(`${PACKAGE}: ${what}`);
  let given: unknown;
  try {
    given = JSON.parse(await readFile(join(folder, PACKAGE), 'utf8'));
  } catch (error) {
    // What JSON.parse says quotes the file.
    return wrong(error instanceof SyntaxError ? 'not JSON' : `it can't be read: ${reasonOf(error)}`);
  }
  if (!isObject(given)) return wrong('not a JSON object');
  const { name, files, scripts } = given;
  for (const field of FIELDS) if (Object.hasOwn(given, field)) wrong(`it has ${field}, and a skill's package holds files and nothing else`);
  for (const field of DEPENDENCIES) if (Object.hasOwn(given, field) && !isEmpty(given[field])) wrong(`it has ${field}, and a skill's package has none of any kind`);
  if (scripts !== undefined && !isObject(scripts)) wrong('its scripts are not a JSON object');
  else for (const script of SCRIPTS) if (Object.hasOwn(scripts ?? {}, script)) wrong(`it has a script ${script}, and npm runs or fetches something for that when it installs the package`);
  const skill = typeof name === 'string' ? PACKAGE_NAME.exec(name)?.[1] : undefined;
  if (skill === undefined) wrong("its name is not a skill's: after any @scope/ it has lower-case letters a to z, digits and single hyphens between them");
  if (!Array.isArray(files) || !files.every((file) => typeof file === 'string')) wrong('its files are not a list that names each file to serve');
  if (problems.length) return;
  return { name: skill!, paths: files as string[] };
}

/** One skill, read and checked. `problems` gets what is wrong, and nothing is given back if anything is. */
async function readSkill(folder: string, adminScope: string, names: Set<string>, problems: string[]): Promise<{ entry: Skill; files: Contents[] } | undefined> {
  const found = await readPackage(folder, problems);
  if (!found) return;
  const { name, paths } = found;
  if (names.has(name)) problems.push(`another skill is named ${name} too`);
  names.add(name);

  if (paths.length > SKILL_LIMITS.files) return void problems.push(`more than ${SKILL_LIMITS.files} files`);
  await checkPaths(folder, paths, problems);
  if (problems.length) return;

  const tooLarge = `more than ${SKILL_LIMITS.bytes} bytes of files`;
  let stated = 0;
  for (const path of paths) stated += (await lstat(join(folder, path))).size;
  if (stated > SKILL_LIMITS.bytes) return void problems.push(tooLarge);

  // Without a prototype, since a file can be named `__proto__`.
  const contents: Record<string, Uint8Array> = Object.create(null);
  const texts = new Map<string, string | undefined>();
  let size = 0;
  for (const path of paths) {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(join(folder, path));
    } catch (error) {
      problems.push(`${path}: it can't be read: ${reasonOf(error)}`);
      continue;
    }
    size += bytes.byteLength;
    contents[path] = bytes;
    const text = textOf(bytes);
    texts.set(path, text);
    if (text === undefined && !path.startsWith('assets/')) problems.push(`${path}: not text in UTF-8`);
    if (lowerAscii(`${path}\n${text ?? ''}`).includes(adminScope)) problems.push(`${path}: it has the name of the service's admin scope, which a chat or a script would read there`);
  }
  if (size > SKILL_LIMITS.bytes) problems.push(tooLarge);
  if (problems.length) return;

  let entry: Skill;
  try {
    // The SDK is given these bytes and never the folder.
    entry = await skillEntry(name, contents);
  } catch (error) {
    const found = SkillCatalogError.isInstance(error) ? error.problems.map(({ message }) => message) : [String(error)];
    problems.push(...found.map((message) => (message.startsWith(MANIFEST) ? message : `${MANIFEST}: ${message}`)));
    return;
  }
  // An escape in quotes can spell what the file's own text doesn't, and an address joins the skill's name to a path.
  const root = entry.uri.slice(0, -MANIFEST.length);
  if (lowerAscii(JSON.stringify([entry.frontmatter, paths.map((path) => root + path)])).includes(adminScope)) {
    return void problems.push(`${MANIFEST}: its frontmatter or a file's address has the name of the service's admin scope, which a chat would read there`);
  }
  const files = paths.map((path): Contents => {
    const uri = root + path;
    const text = texts.get(path);
    if (text === undefined) return { uri, mimeType: 'application/octet-stream', blob: Buffer.from(contents[path]!).toString('base64') };
    return { uri, mimeType: path.endsWith('.md') ? 'text/markdown' : 'text/plain', text };
  });
  return { entry, files };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/** A copy of what was given, so that nobody can change it while it is read. */
function foldersOf(packages: unknown): string[] {
  // A list from code can have holes, which `Array.from` turns into undefined.
  const given: unknown[] = Array.isArray(packages) ? Array.from(packages) : [undefined];
  if (!given.every((folder) => typeof folder === 'string' && isAbsolute(folder))) throw new TypeError("packages must be a list of the absolute path of each skill's package");
  return given as string[];
}

/**
 * Reads a service's skills and checks them, all before it resolves.
 * `packages` has the absolute path of the folder of each skill's
 * package, as npm installed it or linked in from elsewhere. The host
 * calls it once, when the service starts, and hands the result to
 * `createMcpSurface`. It also calls it for a setup, before anything
 * goes online, on what is about to go there, and then only looks at
 * whether it rejects. It serves nothing, writes nothing, fetches
 * nothing and runs nothing in a skill. The files are never read
 * again.
 *
 * Each skill is an npm package, and its files are those that `files`
 * in its `package.json` names, one by one, and nothing more. What
 * else is in the package, or npm puts there, is neither checked nor
 * served, unless `files` names it. No packages is no skills.
 *
 * It rejects unless each skill is in order:
 *
 * - Its `package.json` can be read, and `files` there is a list of
 *   the path of each file from the package's folder, with `/` between
 *   its parts, such as `["SKILL.md", "scripts/find.py"]`. What npm
 *   takes there besides is refused: a folder, a wildcard, and an
 *   entry that begins with `!`, `/` or `./`.
 * - The package holds files and nothing else, so its `package.json`
 *   has no `bin`, `directories`, `main`, `exports` or `workspaces`,
 *   no dependencies of any kind, development ones included, and among
 *   its `scripts` no `preinstall`, `install`, `postinstall`,
 *   `prepublish`, `prepare`, `prepack` or `build`, for each of which
 *   npm runs or fetches something when it installs a package from
 *   git. An empty list of dependencies is taken. Nor is a file
 *   `binding.gyp` at the top named, which npm would build.
 * - Each file named is a plain file in the package that can be read,
 *   spelled there just as it is named, letter case included. A link
 *   is refused, wherever it leads, as the file or as a folder on the
 *   way to it. The package's folder itself may be a link.
 * - Each part of a file's path has only the letters a to z in either
 *   case, digits, `-`, `_` and `.`, and doesn't begin with a dot.
 * - No two of its files have the same path but for letter case.
 * - It has at most 512 files and 16 MiB (16777216 bytes) of them.
 * - No file name ends in `.zip`, `.tar`, `.gz`, `.tgz`, `.7z`, `.jar`
 *   or `.whl`, in any letter case.
 * - Every file is valid UTF-8, but for those under `assets/` at the
 *   top of the skill, which may hold any bytes.
 * - `SKILL.md` is among its files, and begins with YAML
 *   frontmatter that fits the Agent Skills specification: `name`, of
 *   1 to 64 characters, is lower-case letters a to z, digits and
 *   single hyphens between them, `description` is text of 1 to 1024
 *   characters, `compatibility`, if there, is text of 1 to 500, and
 *   `metadata`, if there, maps text to text. Any other field may be
 *   there, `allowed-tools` included.
 * - The frontmatter can be read by the reader in the MCP SDK's
 *   Skills extension, which takes less than all of YAML. Mostly that
 *   means no key twice, no anchor, alias or tag, a value in quotes,
 *   `[]` or `{}` that ends on the line it began, and quotes around a
 *   value with a colon and a space in it. What that reader makes of a
 *   value is what counts here and what is served: `yes` and a date
 *   are text, and `1.0` is a number.
 * - `name` is the package's own name, without any `@scope/`, and no
 *   two skills have the same one.
 * - No file that is valid UTF-8, wherever it is in the skill, holds
 *   `adminScope`, compared without regard to the case of the letters
 *   a to z. A chat or a script would read it there and could ask for
 *   it. A skill can speak of the admin scope without its name.
 *
 * **For whoever writes a skill.** Nobody checks these but the author:
 *
 * - Every person the service lets in can read all of it. It holds no
 *   secret, key, token or password, and nothing about any person or
 *   tenancy group.
 * - It never tells anyone to hand a credential to anything, or to
 *   send what a person holds to an address that isn't the service's
 *   own.
 * - `SKILL.md` points only to files that are named for serving. Any
 *   other isn't there for a chat, and this function doesn't say so.
 * - Its scripts may run on a person's own computer. A script holds no
 *   credential and asks for none, and never tells a person or their
 *   chat to paste one. If it calls the service, it signs the person
 *   in through their own browser, as the service's other scripts do,
 *   and never asks for the admin scope. It sends what it reads to no
 *   address but the service's own.
 * - Only some chat apps load a served skill. So the service's own
 *   description, which every app gets as the instructions, can't
 *   count on the skill being there.
 * - Someone who installed the skill by hand has it twice until they
 *   remove theirs.
 *
 * @throws {TypeError} (by rejecting) `packages` isn't a list of
 *   absolute paths, or `adminScope` isn't a string or is empty.
 * @throws {Error} (by rejecting) A skill isn't in order. The message
 *   names every skill that isn't by its folder, each on a line of its
 *   own with what is wrong with it and the file it is about. A name
 *   is written so that it can't break the line, and nothing of a
 *   file's content is in it but the frontmatter's own words.
 */
export async function readSkills(packages: readonly string[], options: ReadSkillsOptions): Promise<ServiceSkills> {
  const given = foldersOf(packages);
  const adminScope: unknown = options?.adminScope;
  if (typeof adminScope !== 'string' || adminScope === '') throw new TypeError("adminScope must be the name of the service's admin scope");

  const wrong: string[] = [];
  const found: { entry: Skill; files: Contents[] }[] = [];
  const names = new Set<string>();
  for (const folder of given) {
    const problems: string[] = [];
    try {
      const skill = await readSkill(folder, lowerAscii(adminScope), names, problems);
      if (skill) found.push(skill);
    } catch (error) {
      problems.push(`it can't be read: ${reasonOf(error)}`);
    }
    if (problems.length) wrong.push(`- ${oneLine(folder)}: ${problems.map(oneLine).join('; ')}`);
  }
  if (wrong.length) throw new Error(`These skills are not in order:\n${wrong.join('\n')}`);

  const entries = found.map(({ entry }) => deepFreeze(entry)).sort((a, b) => (a.frontmatter.name < b.frontmatter.name ? -1 : 1));
  const served: ServiceSkills = Object.freeze({ names: Object.freeze([...names]) });
  made.set(served, {
    adminScope,
    entries,
    entriesByUri: new Map(entries.map((entry) => [entry.uri, entry])),
    files: new Map(found.flatMap(({ files }) => files.map((file) => [file.uri, Object.freeze(file)]))),
  });
  return served;
}

/** What `readSkills` made for a service with this admin scope, or what is wrong with it. */
export function skillsMadeFor(value: unknown, adminScope: string): Skills | string {
  const skills = typeof value === 'object' && value !== null ? made.get(value) : undefined;
  if (!skills) return 'skills must be what readSkills gave';
  if (skills.adminScope !== adminScope) return 'skills were read for another admin scope than the service has';
  return skills;
}

/** The capabilities that say a server has skills. */
export const SKILLS_CAPABILITIES = { resources: {}, extensions: { [SKILLS_EXTENSION_ID]: {} } };

/** A chat app may keep each answer for an hour, for the person it is for. The SDK gives these fields by itself only in the newest revision, and never to the extension's own methods. */
const KEPT = { ttlMs: 3_600_000, cacheScope: 'private' } as const;

const notServed = () => new ProtocolError(ProtocolErrorCode.InvalidParams, 'There is no skill or file at that address.');

/** Params as they came. The one that is used is looked up in a table, where anything but a served address isn't found. */
const ANY_PARAMS: StandardSchemaV1<unknown, { readonly uri?: unknown }> = {
  '~standard': { version: 1, vendor: 'mcp-tools-surface', validate: (value) => ({ value: value ?? {} }) },
};

/** Answers what is asked about skills. The SDK's own `SkillsExtension` needs its `McpServer`, and how it is attached may still change. */
export function serveSkills(server: Server, { entries, entriesByUri, files }: Skills): void {
  server.setRequestHandler(SKILLS_LIST_METHOD, { params: ANY_PARAMS }, () => ({ skills: entries, ...KEPT }));
  server.setRequestHandler(SKILLS_GET_METHOD, { params: ANY_PARAMS }, ({ uri }) => {
    const skill = entriesByUri.get(uri as string);
    if (!skill) throw notServed();
    return { skill, ...KEPT };
  });
  // These have params of their own too, or the SDK answers a missing `uri` or an odd `cursor` as a failure of the server's.
  server.setRequestHandler('resources/read', { params: ANY_PARAMS }, ({ uri }) => {
    const file = files.get(uri as string);
    if (!file) throw notServed();
    return { contents: [{ ...file }], ...KEPT };
  });
  server.setRequestHandler('resources/list', { params: ANY_PARAMS }, () => ({ resources: [], ...KEPT }));
  server.setRequestHandler('resources/templates/list', { params: ANY_PARAMS }, () => ({ resourceTemplates: [], ...KEPT }));
}
