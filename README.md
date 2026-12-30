# mcp-tools-surface

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions; no human has read the code. It has tests through the
> MCP SDK's own client and raw sockets, against a real command runner on
> PostgreSQL 18, but treat it as unaudited: this is where MCP's tool list,
> tenant choice and scope challenge are decided. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

The MCP endpoint of a service: each query and mutation of its GraphQL schema
that allows `CHAT`, or a role the schema marks for chat, is one MCP tool,
served over stateless Streamable HTTP with the official MCP TypeScript SDK
(`@modelcontextprotocol/server` 2.4.0, pinned). It serves the 2026-07-28
revision and the older ones that begin with `initialize`. A tool call runs
through [graphql-command-runner](../graphql-command-runner)'s `execute`;
nothing calls a resolver. It checks no token and never sees one: the host does
that with [jwt-tenant-auth](../jwt-tenant-auth) and hands over what it found.
The input schemas come from
[graphql-input-json-schema](../graphql-input-json-schema). It can also hand
out Agent Skills, through MCP's Skills extension.

The full contract is in [spec/api.d.ts](spec/api.d.ts). What follows is what
you need to mount it.

## Usage

`runner`, `tokenCheck`, `logger` and `mcpIsOn` are the host's own.

```ts
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { callerOrRefusal } from 'jwt-tenant-auth';
import { answerMcpRefusal, createMcpSurface, type McpHostDecision } from 'mcp-tools-surface';
import { headersOf, requestPath } from 'node-http-refusal';

const settings = { resourceMetadataUrl: 'https://shelf.example.org/.well-known/oauth-protected-resource/mcp' };
const mcp = mcpIsOn ? createMcpSurface({ runner, ...settings }) : undefined;

async function decide(req: IncomingMessage, res: ServerResponse): Promise<McpHostDecision> {
  let ended = false;
  res.once('close', () => (ended = true));

  const headers = headersOf(req);
  const result = await callerOrRefusal(() => tokenCheck.authenticate(headers), logger);
  if (!result.ok && result.outcome !== 'tenantNotNamed') return result;

  return {
    ...result, // the whole result, the tenants and their names included
    async callerInTenant(tenant) {
      if (ended) return { ok: false, outcome: 'internal' };
      const found = await callerOrRefusal(() => tokenCheck.authenticateInTenant(headers, tenant), logger);
      if (!found.ok && found.outcome === 'tenantNotNamed') throw new Error('a tenant was named');
      return found;
    },
  };
}

async function route(req: IncomingMessage, res: ServerResponse) {
  if (requestPath(req.url) !== '/mcp') return void res.writeHead(404).end(); // your other routes
  const decision = await decide(req, res);

  if (mcp) {
    // It has answered by the time it rejects: only log.
    await mcp.handle(req, res, decision).catch((error) => logger.error('MCP request failed', { error }));
  } else if (!decision.ok) {
    // MCP is off: refusals still look as they do when it is on.
    await answerMcpRefusal(req, res, decision, settings).catch((error) => {
      logger.error('MCP refusal failed', { error });
      res.writeHead(500).end(); // nothing was answered, so answer here
    });
  } else {
    res.writeHead(404).end();
  }
}

const server = createServer();
server.on('request', route);
server.on('checkContinue', route); // or Node answers `Expect: 100-continue` itself
```

`handle` and `answerMcpRefusal` take HTTP/2 requests too.

## What the host must do

- **Route the path itself**, for both `request` and `checkContinue`. `handle`
  answers whatever it is given.
- **Check the token** and pass the decision: a refusal as it is, or
  jwt-tenant-auth's whole result (a caller, or `tenantNotNamed`) plus
  `callerInTenant`. `callerInTenant` must not reject, and must give no caller
  once the request has ended.
- **Catch `handle`'s rejection and only log it.** It has already answered. The
  package itself logs nothing.
- **Answer itself if `answerMcpRefusal` rejects**: nothing has been written.
  It rejects only for a wrong refusal or wrong settings.
- **Serve the protected-resource metadata** at `resourceMetadataUrl`. The
  origin of that address is also the only `Origin` served.
- **Set how long a body may take** (the server's `requestTimeout`).

## Skills

```ts
const skills = await readSkills(['/app/node_modules/shelf-help'], { adminScope: 'shelf:admin' });
const mcp = createMcpSurface({ runner, ...settings, skills });
```

A skill is an npm package. Its `package.json` names the skill, and in `files` each
file to serve:

```json
{ "name": "shelf-help", "version": "1.0.0", "files": ["SKILL.md", "scripts/find.py"] }
```

`readSkills` reads each of those files once, checks it and keeps it in memory.
Nothing else in the package is served, its `package.json` and README included. It
rejects with every skill that isn't in order: a folder or a wildcard in `files`, a
file that isn't there, a link, an odd file name, an archive, text that isn't
UTF-8, over 512 files or 16 MiB, frontmatter that doesn't fit, or a text that
names the service's admin scope. The package holds files and nothing else, so
dependencies, `main`, `exports` and `bin`, and scripts that npm would run on
installing it are refused too. `createMcpSurface` takes only what `readSkills`
gave.

Every caller with a valid token can read all of every skill, so a skill holds
no secret and nothing about a person. A chat app may keep a skill for an hour.
The contract's `readSkills` lists what else the author has to see to.

## What it does

- **Tools** are named after their operations and take exactly their arguments.
  `createMcpSurface` throws a `TypeError` naming every problem it finds,
  including a tool text that names the service's admin scope.
- **Tool list:** a caller sees the tools that a role counting for them, in at
  least one of their tenants, allows. Scopes don't change the list.
- **Tenants:** with several tenants, or none chosen yet, every tool also takes
  an optional `tenant` argument, an ID. A call that names a tenant is always
  checked by `callerInTenant`.
- **Scopes:** a call without the scope its operation needs gets a 403
  `insufficient_scope` challenge before anything runs.
- **Refusals:** `Origin`, method, encoding, `Content-Type`, `Accept` and stated
  length are checked before any of the body is read. Bodies are limited to
  1 MiB by default (`maxRequestBodySize`), and batches are refused.
- **Stateless:** no sessions, no notifications, no subscription streams.
- **Slow operations:** every answer is sent whole once the call ends. In an
  older revision it is an event stream with one event, but that too is sent at
  the end, with nothing sent meanwhile. A proxy's idle timeout therefore
  applies to slow operations.

**Which operations are tools limits MCP only.** The same token works on the
service's other surfaces, with every role the runner counts for it. Don't treat
leaving an operation out of the tools as access control.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
```

The tests start one embedded PostgreSQL 18 cluster per run, with a database for
each small shelf service (`test/fixtures/shelf`). The end-to-end tests use
`@modelcontextprotocol/client` 2.4.0, in an older revision and in 2026-07-28,
with jwt-tenant-auth's real token check against its local issuer and the real
runner. Others use a stand-in runner and hand-made decisions. Refusals and
limits are also checked over raw sockets and cleartext HTTP/2. The host they
run in is `test/support/host.ts`. They need Node 24 or later for
`--test-global-setup`.

The siblings are installed as copies (`install-links=true`), so every
package shares one copy of `graphql`. After rebuilding a sibling, run
`npm run refresh-siblings`; `npm test` refuses to run against stale copies.
