---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's solution plan and spike results; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: tests through the official MCP SDK client (2025 `initialize` era and the pinned 2026-07-28 revision) over real HTTP, against the real `graphql-command-runner` on an embedded PostgreSQL 18 and jwt-tenant-auth's real token check with its local issuer. They cover the tool list (names, descriptions, hints, exact input schemas, instructions), calls and their generated responses with bare-ID links and wire forms, declared errors, NotFound, roles, masked failures, idempotency keys, tenant isolation, the tenant argument (several tenants, no default, header agreement and disagreement), the 401 and 403 challenges, refusals before any body over raw sockets (no 100 Continue, connection closed), the body limit by stated length and while streaming, and refusal of subscription streams.
- 0.2.0 was written the same way, unattended and unreviewed: it moves the surface to graphql-command-runner's rewritten runner (`service` and `ExecuteResult`) and jwt-tenant-auth 0.2.0 (`tenantNotNamed`), and adds the security review's conditions: the tenant argument on every tool and always checked, no tenant picked from the token's list, the `Origin` check, refusal of `Mcp-Method`/`Mcp-Name` headers that disagree with the body, and private cache hints. Tests for each were added.
- 0.3.0 was written the same way (by Claude Opus 5.6), unattended and with no human review: only a caller with several tenants to choose from gets the tenant argument, a one-tenant caller who sends it anyway is refused with the reason, and each tool's input schema is compiled once at startup. Tests for each caller were added or changed; the compiling was only measured by hand.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no HTTP/2 or TLS, no test against a real Auth0 token or a third-party MCP client, and no check of how MCP clients other than the SDK's react to the challenges.
