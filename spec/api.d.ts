// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

import type { CommandRunner } from 'graphql-command-runner';
import type {
  Authenticated,
  CheckFailed,
  Refused,
  TenantNotNamed,
} from 'jwt-tenant-auth';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';

/** What a login challenge is made from. */
export interface McpChallengeSettings {
  /**
   * The full address of the service's protected-resource metadata, an
   * absolute http or https URL on the service's public origin. It
   * comes from the service's settings, never from a request.
   */
  readonly resourceMetadataUrl: string;
}

/** Everything `createMcpSurface` takes. */
export interface McpSurfaceOptions {
  /**
   * The service's runner. Its `service` says what the tools are, its
   * `countedRoles` which of a caller's roles count, and its `execute`
   * runs every call.
   */
  readonly runner: Pick<
    CommandRunner,
    'service' | 'countedRoles' | 'execute'
  >;
  /** As in `McpChallengeSettings`. */
  readonly resourceMetadataUrl: string;
  /**
   * The most bytes a request's body may have, a whole number from 1
   * up. Default: 1048576, which is 1 MiB.
   */
  readonly maxRequestBodySize?: number;
  /**
   * The service's skills, as `readSkills` gave them. Default: none,
   * and a result with no skill in it is the same.
   */
  readonly skills?: ServiceSkills;
}

/**
 * A service's skills, checked and held in memory with every byte that
 * will be served. Only `readSkills` makes one, and it never changes.
 */
export interface ServiceSkills {
  /** Each skill's name, in the order they were given. */
  readonly names: readonly string[];
}

/** What `readSkills` takes besides the skills. */
export interface ReadSkillsOptions {
  /** The name of the service's admin scope, as its schema has it. */
  readonly adminScope: string;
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
 *
 * @spec(partly: "framework-runtime:requirements.mcp.skills-served")
 * Which skills there are, and where each is, is the host's, and
 * putting them online is the setup's.
 */
export declare function readSkills(
  packages: readonly string[],
  options: ReadSkillsOptions,
): Promise<ServiceSkills>;

/**
 * Sets up the MCP endpoint of one service. It works out once, from
 * the schema alone, which operations are tools: those that allow
 * `CHAT` or a role the schema marks for chat. A service with none is
 * set up all the same and lists no tools. It opens nothing and
 * fetches nothing. The host doesn't call it for a service whose MCP
 * is off.
 *
 * @throws {TypeError} One of these holds. The message names every
 *   one that does, each on a line of its own:
 *
 *   - An option isn't as `McpSurfaceOptions` says. For `skills` that
 *     is anything `readSkills` didn't give, or gave for another
 *     `adminScope` than the service's.
 *   - The arguments of an operation that is a tool can't be written
 *     out in full, such as an input type that contains itself.
 *   - The service's description, or the name, description or input
 *     schema of a tool (the descriptions of its arguments, input
 *     fields and enum values included), contains the name of the
 *     service's admin scope, compared without regard to the case of
 *     the letters a to z. A chat client would read it there and could
 *     ask for it.
 *
 * `McpSurface` says what is served.
 *
 * @spec(partly: "framework-runtime:requirements.mcp.tool-per-operation")
 * Saying which roles are marked for chat is the runner's.
 * @spec(partly: "framework-runtime:requirements.auth.scope-by-effect")
 * Refusing a service that marks `SCRIPT` is the runner's.
 */
export declare function createMcpSurface(
  options: McpSurfaceOptions,
): McpSurface;

/**
 * Gives the caller in one tenant, for the request it was made for. It
 * takes the tenant's ID as a tool call names it, in any case. It
 * answers as jwt-tenant-auth's `authenticateInTenant` does for the
 * same request, a check that throws given as `CheckFailed`: a
 * malformed ID, or a `Tenant-Id` header that names another tenant, is
 * `badInput`, and a tenant the token doesn't list is `notAllowed`.
 *
 * The host makes one for each request, bound to the token it has
 * already checked. It never shows the token or its claims, never
 * rejects, and gives no caller once the request has ended.
 */
export type CallerInTenant = (
  tenantId: string,
) => Promise<Authenticated | Refused | CheckFailed>;

/**
 * What the host's token check found for one request:
 *
 * - `Authenticated`: a caller, with the tenants their token lists.
 * - `TenantNotNamed`: a valid token, with no tenant chosen yet.
 * - `Refused` or `CheckFailed`: a refusal. It comes with no way to
 *   get a caller.
 */
export type McpHostDecision =
  | ((Authenticated | TenantNotNamed) & {
      readonly callerInTenant: CallerInTenant;
    })
  | Refused
  | CheckFailed;

/**
 * The MCP endpoint of one service, ready to be mounted. It checks no
 * token and never sees one: the host does that, and hands over what
 * it found with each request.
 *
 * It speaks MCP over Streamable HTTP, in the revision 2026-07-28 and
 * in the older ones that begin with `initialize`. Over this same
 * transport, an `initialize` may ask for 2024-10-07, 2024-11-05,
 * 2025-03-26, 2025-06-18 or 2025-11-25. It takes a batch in none of
 * them, though 2025-03-26 has batches. It offers tools and, when it
 * was given any, the service's skills. It keeps no session, gives no
 * session ID, and sends nothing but the answer to each request.
 *
 * **What comes first.** With a refusal, the answer is the one
 * `answerMcpRefusal` gives, and none of the body is read. With
 * anything that isn't an `McpHostDecision`, it is the 500 under
 * "Failures". Otherwise the first row that fits applies, before any
 * of the body is read and before any `100 Continue`:
 *
 * | Request | Answer |
 * | --- | --- |
 * | an `Origin` other than the service's own | 403 |
 * | any method but POST | 405, `Allow: POST` |
 * | a `Content-Encoding` other than `identity` | 415 |
 * | a `Transfer-Encoding` other than `chunked` | 415 |
 * | a `Content-Type` other than `application/json` | 415 |
 * | an `Accept` that doesn't name both types below | 406 |
 * | a stated length over `maxRequestBodySize` | 413 |
 *
 * The two types are `application/json` and `text/event-stream`. Each
 * has to be written out, in any letter case and with any parameters,
 * a `q` of 0 included. A wildcard counts for neither, and no `Accept`
 * at all is refused too, in every revision.
 *
 * The service's own origin is exactly the `origin` of
 * `resourceMetadataUrl` as `URL` gives it. Any other value is
 * refused, `null` and a header sent more than once included. Both
 * rows about an encoding also give `Accept-Encoding: identity`.
 *
 * Then the body is read, up to `maxRequestBodySize`, and a longer one
 * gets the 413 as well. These are refused before anything runs:
 *
 * | Request | Answer |
 * | --- | --- |
 * | a JSON array, which is a batch | 400 |
 * | an `Mcp-Method` or `Mcp-Name` unlike the body | 400 |
 *
 * So is a request in the revision 2026-07-28 that lacks one of those
 * two headers where MCP asks for it. They decide nothing else.
 * Whether a request is a tool call, which tool it names and which
 * scope it needs come from its body. Whatever else MCP says about a
 * request is as MCP says.
 *
 * None of these answers has a challenge, and each has a JSON-RPC
 * error as its body:
 *
 * | Answer | Code | `id` |
 * | --- | --- | --- |
 * | the 403 | the `jsonrpc` code for `notAllowed` | null |
 * | the 400 for `Mcp-Method` or `Mcp-Name` | -32020 | below |
 * | any other | the `jsonrpc` code for `badInput` | null |
 *
 * The codes are the runner's, but for -32020, which is MCP's own for
 * this. With it, the `id` is the request's when that is a string or a
 * number, and null otherwise. After an answer given without reading
 * the whole body, the connection closes on HTTP/1.1, and the stream
 * ends on HTTP/2.
 *
 * **The form of an answer.** A request in the revision 2026-07-28 is
 * answered with one JSON object, as `application/json`. In an older
 * one the answer is a `text/event-stream` that holds one event, the
 * same object, and then ends. Every refusal and challenge here is
 * `application/json` in all of them. `subscriptions/listen`, which
 * only 2026-07-28 has, is refused there with a 200 and the JSON-RPC
 * error -32603. An older one answers it as any method it doesn't
 * know. Nothing is held open.
 *
 * **The server.** Its name is the service's. Its version is always
 * `1`, which says nothing of the service's own. Its instructions are
 * the schema's own description, left out when there is none.
 *
 * **The tools.** Each operation `createMcpSurface` found to be a tool
 * is one, with the operation's name and its description in the
 * schema. No other operation is, whoever asks. Its hints are:
 *
 * | Hint | True for |
 * | --- | --- |
 * | `readOnlyHint` | a query |
 * | `destructiveHint` | a mutation whose effect is `DESTRUCTIVE` |
 * | `idempotentHint` | a query, or an idempotent mutation |
 *
 * Each of the three is always given. No other hint is.
 *
 * The input schema is the JSON Schema of exactly the operation's
 * arguments, as the runner's `service.schema` has them, so an
 * argument the runner adds, such as `idempotencyKey`, is there too.
 * It is written out in full, with no references. Every scalar of the
 * framework's or the service's own is a string. `Date` and `DateTime`
 * have the `format` `date` and `date-time`. `ID` and `Decimal` say
 * their form in words.
 *
 * **Listing the tools.** A caller is shown a tool when, in at least
 * one of their tenants, a role that counts for them is one that the
 * operation allows and is `CHAT` or marked for chat. The roles that
 * count are those the runner's `countedRoles` gives. The caller's
 * scopes don't matter: without the scope a tool needs, they still see
 * it, and calling it gives the challenge for that scope.
 *
 * The caller in each other tenant comes from `callerInTenant`. A
 * tenant it refuses as `badInput` or `notAllowed` adds no tools. So
 * for a request whose `Tenant-Id` header names a tenant, the list is
 * for that tenant alone, the only one its calls could run in.
 *
 * It is worked out anew for each request and never kept. The tools
 * are in the order of `service.operations`, all in one answer.
 * Listing runs no operation, and needs no scope and no tenant to be
 * chosen. No answer says that something was left out.
 *
 * **The tenant argument.** When the token lists several tenants, or
 * none is chosen yet, every tool also takes an optional `tenant`, a
 * string. Its schema has a `oneOf` with an entry for each tenant the
 * token lists, in the decision's order: `const` is the tenant's ID as
 * the decision gives it, in lower case, and `title` its name. An
 * entry has no `title` when the decision's `tenantNames` has no name
 * for that tenant, or has one that breaks the rule on
 * jwt-tenant-auth's `TenantNames` or has the form of an ID, in any
 * letter case. The argument's description says that the value is an
 * ID, written as listed. It also says where a call runs without it,
 * by ID, or, when none is chosen yet, that a call has to name one.
 * The list is only for showing: `callerInTenant` decides about every
 * tenant a call names.
 *
 * A name is someone's own text, and a chat model reads it here. So it
 * is given only as that `title`, and in nothing else this package
 * writes: no description, instructions, message or header. It
 * decides nothing: a call's `tenant` is only ever read as an ID. The
 * rule on `TenantNames` is applied to the name as the token gives it.
 * A name is given unchanged or left out whole, never shortened,
 * cleaned or normalised.
 *
 * A call may name its tenant there even when the caller's tools don't
 * list the argument. It is always taken out and given to
 * `callerInTenant` before the rest is held against the input schema,
 * so it is never ignored and never counts as an argument that doesn't
 * fit. When `callerInTenant` gives a caller whose `tenantId` isn't
 * the ID the call named, with A to Z in lower case, that is a failure
 * under "Failures" and nothing runs.
 *
 * **Calling a tool.** The first of these that applies is the answer:
 *
 * 1. The name isn't a tool's: MCP's own answer for a tool that
 *    doesn't exist, the JSON-RPC error -32602. It is the same
 *    whether an operation has that name or none does, and has no
 *    challenge.
 * 2. The call has a `tenant` that isn't a string, or that
 *    `callerInTenant` refuses as `badInput` or `notAllowed`: a tool
 *    error. Its message is the one `callerInTenant` gave, unchanged,
 *    which never says whether a tenant the token doesn't list exists.
 * 3. The call has no `tenant` and none is chosen yet: a tool error
 *    that says to name one.
 * 4. The caller lacks the scope the operation needs: the scope
 *    challenge below.
 * 5. The other arguments don't fit the input schema: a tool error.
 * 6. The operation runs, through the runner's `execute`, as the
 *    caller in the tenant named, or else in the one the host chose.
 *
 * The caller given to `execute` is the very object the host or
 * `callerInTenant` gave, unchanged. This package never makes, copies
 * or alters a caller, and never refuses a call for its roles: only
 * the runner does.
 *
 * A tool the caller wasn't shown is called like any other, and the
 * runner refuses it when none of their counted roles allows it. Only
 * someone who signed in with the admin scope can have a role that
 * allows it without being shown it, and for them it runs.
 *
 * What the runner gives is a tool result with one text block:
 *
 * | Outcome | Text | `isError` |
 * | --- | --- | --- |
 * | `ok` | `result` as JSON | left out |
 * | `notFound`, `declaredError` | `result` as JSON | true |
 * | any other | the runner's `message` | true |
 *
 * `result` is sent unchanged, so a declared error has its type name
 * and fields in it, and a link is a bare ID. When `result` is null
 * for a `notFound`, the text is the `NotFound` in `errors` instead.
 * A `missingScope` from `execute` gets the scope challenge, never a
 * tool error. A tool error that this package gives itself is one text
 * block too, with a message.
 *
 * **The scope challenge.** It is a 403 sent before the call runs. Its
 * `WWW-Authenticate` is `Bearer` with `error="insufficient_scope"`,
 * an `error_description`, `scope` with the one scope the runner says
 * the operation needs, and `resource_metadata` with the metadata's
 * address. Its body is a JSON object with the same `error` and
 * `error_description`.
 *
 * In a header, an `error_description` is printable ASCII with no `"`
 * or `\`. A message that isn't is replaced there by a fixed sentence
 * of this package's.
 *
 * **When the token no longer holds.** If `callerInTenant` gives
 * `unauthenticated` or `CheckFailed`, for a call or for the list, the
 * whole request gets the answer `answerMcpRefusal` gives for it, and
 * nothing runs. If it rejects, or gives anything that is none of its
 * three results, that is a failure under "Failures", and nothing
 * runs.
 *
 * **The skills.** Those in the option `skills` are offered by MCP's
 * Skills extension, `io.modelcontextprotocol/skills`, in every
 * revision spoken here. Every caller is offered the same ones and
 * gets the same bytes, whatever their roles, scopes and tenants, and
 * with no tenant chosen too. A request without a valid token gets
 * the refusal any other gets. What is served was all read by
 * `readSkills`: no request makes this package read a file, and no
 * file changes while the service runs.
 *
 * | Method | Answer |
 * | --- | --- |
 * | `skills/list` | every skill's entry, in order of name, at once |
 * | `skills/get` | the entry of the skill whose `SKILL.md` it names |
 * | `resources/read` | one file of a skill |
 * | `resources/list` | an empty list |
 * | `resources/templates/list` | an empty list |
 *
 * A file's address is `skill://<name>/<path>`, with the skill's name
 * and the file's path in its folder, and a skill's own address is
 * that of its `SKILL.md`. An entry has that `uri`, the whole
 * `frontmatter` as JSON, and in `resources` each of the skill's files
 * once, in the order of their addresses by character code, with its
 * `uri`, its `size` in bytes and its `digest`, `sha256:` and
 * the SHA-256 of its bytes in lower-case hexadecimal. So an app can
 * tell when a skill changed. A `SKILL.md` deeper in a skill is a file
 * like any other, not a skill of its own.
 *
 * A file that is valid UTF-8 is sent as `text`, any other as a
 * base64 `blob`, and either way it is the file's exact bytes. Its
 * `mimeType` is `text/markdown` for a text file whose name ends in
 * `.md`, `text/plain` for any other text file, and
 * `application/octet-stream` for the rest. No list has a further
 * page, and a `cursor` sent with one is ignored.
 *
 * An address is compared as it is written. For any that isn't in the
 * table, `skills/get` and `resources/read` answer the JSON-RPC error
 * -32602, in every revision, with the same message whatever the
 * address was and no `data`. The address isn't repeated, since a
 * client can put any text in it. The same goes for a file's address
 * given to `skills/get`.
 *
 * The capabilities have `resources`, with nothing in it, and the
 * extension, without `directoryRead`. Without skills neither is
 * there, and each of the five methods is answered as any method MCP
 * doesn't know. Neither the tools nor the instructions change with
 * the skills, so an app without the extension has what it had.
 *
 * **What may be kept.** The answers that MCP lets a client cache are
 * the tool list, `server/discover` and the five about skills. A tool
 * list depends on the caller and can hold their tenants' IDs and
 * names. So in 2026-07-28 the first two always have the `cacheScope`
 * `private` and a `ttlMs` of 0. In the older revisions the tool list
 * has neither field, and there is no `server/discover`. The five have
 * `private` too, and a `ttlMs` of 3600000, which is an hour, in every
 * revision. Every answer, in any revision, also has the header
 * `Cache-Control: no-store`.
 *
 * **The admin scope.** Nothing this package writes names it, and no
 * text file of a skill does, as `readSkills` says. A record's own
 * text or a message a handler wrote is sent as it is.
 *
 * **What this doesn't guard.** Which operations are tools limits what
 * can be reached over MCP, and nothing else. The same token works on
 * the service's other surfaces, with every role the runner counts for
 * it.
 *
 * **Failures.** When this package fails outside `execute`, a tool
 * call gets a tool error and any other request a 500 with a JSON-RPC
 * error. Both say `Unexpected error.` and nothing more. An answer
 * that had begun is cut off.
 *
 * This package logs nothing. Once its answer is written, or cut off,
 * `handle` rejects with what was thrown, as it was thrown, so the
 * host logs it once in its own form. For something given that isn't
 * an `McpHostDecision`, that is a `TypeError` with a fixed text and
 * nothing of what was given. When `callerInTenant` rejects, it is
 * what that rejected with. When it gives something that is none of
 * its three results, or a caller in another tenant than the call
 * named, it is an `Error` with a fixed text and nothing of the
 * request. A client that goes away isn't a failure and doesn't make
 * it reject. What the runner or the token check finds wrong is
 * theirs to log.
 *
 * @spec(partly: "framework-runtime:requirements.mcp.tool-per-operation")
 * Running the operation, choosing the fields it returns, and saying
 * which roles count are the runner's.
 * @spec(partly: "framework-runtime:requirements.mcp.skills-served")
 * Refusing a request without a valid token is the host's.
 * @spec(partly: "framework-runtime:requirements.mcp.login-discovery")
 * Serving the metadata, and accepting tokens issued for it, are the
 * host's.
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 * Reading the token and the `Tenant-Id` header is the token check's,
 * and dropping roles is the runner's.
 * @spec(partly: "framework-runtime:requirements.auth.scope-by-effect")
 * Which scope an operation needs, and what the admin scope changes,
 * are the runner's.
 * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
 * The table of codes, and what each outcome is, are the runner's.
 * @spec(partly: "framework-runtime:requirements.responses.same-everywhere")
 * Choosing the fields is the runner's.
 */
export interface McpSurface {
  /**
   * Answers one request, on HTTP/1.1 or HTTP/2, that the host has
   * checked the token of. The host gives it both `request` and
   * `checkContinue` events for the MCP path, which it compares
   * itself: this answers whatever it is given. It is safe to call
   * concurrently, and resolves once the request is dealt with. It
   * rejects only after it has dealt with the request itself, so the
   * host has nothing to answer, only to log. The host has to catch
   * it.
   */
  handle(
    req: NodeRequest,
    res: NodeResponse,
    decision: McpHostDecision,
  ): Promise<void>;
}

/**
 * Answers a request that the host's token check gave no caller for,
 * in MCP's form. It needs no service set up, so the host uses it at
 * the MCP path while MCP is off too, and nobody can tell from a
 * refusal whether it is on:
 *
 * | Refusal | Answer |
 * | --- | --- |
 * | `unauthenticated` | 401, with the login challenge |
 * | `notAllowed` | 403 |
 * | `badInput`, `tenantNotNamed` | 400 |
 * | `internal` | 500 |
 *
 * The login challenge is a `WWW-Authenticate` of `Bearer` with
 * `resource_metadata`, the metadata's address, and no `scope`: a
 * client takes the scopes from the metadata, so the answer shows
 * nothing of the service but its public address. When the request has
 * an `Authorization` header, it also has `error="invalid_token"` and
 * an `error_description`, in the form `McpSurface` gives. A header
 * with an empty value counts as sent, like any other: only whether
 * it's there matters, and its value is never read. So the host can
 * empty the header before it hands the request on. The body is
 * JSON, with `error`, always `invalid_token`, and
 * `error_description`. It is at most 1 KiB: a message that would make
 * it longer is replaced by `A valid bearer token is required.`
 *
 * No other answer has a challenge, since signing in again would
 * change nothing. Its body is a JSON-RPC error with a null `id`, the
 * runner's `jsonrpc` code for the outcome, and the refusal's message,
 * or `Unexpected error.` for the 500. For `tenantNotNamed` the code
 * is that for `badInput`, and no answer ever lists the tenants.
 *
 * The answer depends on the kind of refusal and its message, on the
 * metadata's address, which is at the public address, and on nothing
 * of the request but whether it has an `Authorization` header and
 * whether it is a HEAD, which gets no body. None of the request's own
 * body is read and no `100 Continue` is sent. Afterwards the
 * connection closes on HTTP/1.1, and the stream ends on HTTP/2. It is
 * safe to call concurrently, and resolves once the request is dealt
 * with. It has `Cache-Control: no-store`, as every answer has.
 *
 * @throws {TypeError} (by rejecting, with nothing answered) `refusal`
 *   is none of the five, or `settings` isn't as
 *   `McpChallengeSettings` says.
 *
 * @spec(partly: "framework-runtime:requirements.mcp.login-discovery")
 * Serving the metadata is the host's.
 * @spec(partly: "framework-runtime:requirements.errors.codes-per-surface")
 * The table of codes is the runner's.
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 * Checking the token, and using this wherever the host's rules say
 * MCP's form applies, are the host's.
 */
export declare function answerMcpRefusal(
  req: NodeRequest,
  res: NodeResponse,
  refusal: Refused | TenantNotNamed | CheckFailed,
  settings: McpChallengeSettings,
): Promise<void>;
