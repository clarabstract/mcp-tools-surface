// Choosing a tenant over MCP: the tenant argument for a caller in several
// tenants (and only for them), the Tenant-Id header, and the two disagreeing.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES } from './support/cluster.ts';
import { READ, newWireId, parsed, startService, tenantA, tenantB, textOf, type TestService } from './support/service.ts';

const both = { [tenantA]: ['MEMBER'], [tenantB]: ['MEMBER', 'ADMIN'] };

for (const mode of ['legacy', 'modern'] as const) {
  describe(`tenant choice (${mode} negotiation)`, () => {
    let service: TestService;
    before(async () => {
      service = await startService(`tenancy_${mode}`);
    });
    after(async () => {
      await service.close();
    });

    const whoami = async (client: Awaited<ReturnType<TestService['client']>>, args: Record<string, unknown> = {}) =>
      client.callTool({ name: 'whoami', arguments: args });

    const refusesBadTenants = async (client: Awaited<ReturnType<TestService['client']>>) => {
      for (const [tenant, message] of [
        [newWireId(), /^Not allowed: the token does not list the caller in that tenant\.$/],
        ['junk', /malformed/],
        [7, /must be a tenant ID, as text/],
        [null, /must be a tenant ID, as text/],
      ] as const) {
        const refused = await whoami(client, { tenant });
        assert.equal(refused.isError, true, String(tenant));
        assert.match(textOf(refused), message);
      }
    };

    it('gives a caller in several tenants an optional tenant argument on every tool, whose description lists the tenants the token lists', async () => {
      const client = await service.client(await service.token({ tenants: both }), { mode });
      const { tools } = await client.listTools();
      for (const tool of tools) {
        assert.deepEqual(tool.inputSchema.properties!['tenant'], {
          type: 'string',
          examples: [tenantA, tenantB],
          description: `The tenant to run in, one of yours: ${tenantA}, ${tenantB}. Without it the call runs in the tenant the Tenant-Id header names, or else your default one.`,
        });
        assert.ok(!(tool.inputSchema.required ?? []).includes('tenant'));
      }
    });

    it('runs in the tenant the argument names, with the roles there, and otherwise in the default', async () => {
      const client = await service.client(await service.token({ tenants: both }), { mode });
      const inB = parsed(await whoami(client, { tenant: tenantB })) as { tenantId: string; roles: string };
      assert.equal(inB.tenantId.length, 36);
      const inDefault = parsed(await whoami(client)) as { tenantId: string };
      assert.notEqual(inB.tenantId, inDefault.tenantId);
      // Only tenant B gives this caller ADMIN.
      assert.equal(parsed(await client.callTool({ name: 'adminReport', arguments: { tenant: tenantB } })), 'all good');
      assert.equal((await client.callTool({ name: 'adminReport', arguments: {} })).isError, true);
      // A write lands in the tenant named.
      const added = await client.callTool({ name: 'addShelf', arguments: { name: `B only ${mode}`, tenant: tenantB } });
      assert.equal(added.isError, undefined, textOf(added));
      const superuser = service.db.connect(ROLES.superuser);
      const rows = await superuser`select tenant_id from shelf where name = ${`B only ${mode}`}`;
      assert.deepEqual(rows.map((r) => r.tenant_id), [inB.tenantId]);
    });

    it('lists tools for a caller in several tenants with no default, and refuses a call that names none as bad input', async () => {
      const client = await service.client(await service.token({ tenants: both, defaultTenant: undefined }), { mode });
      const { tools } = await client.listTools();
      assert.ok(tools.every((t) => t.inputSchema.properties!['tenant']));
      const none = await whoami(client);
      assert.equal(none.isError, true);
      assert.match(textOf(none), /marks no default tenant/);
      assert.match((tools[0]!.inputSchema.properties!['tenant'] as { description: string }).description, /marks no default tenant/);
      const named = parsed(await whoami(client, { tenant: tenantA })) as { tenantId: string };
      assert.ok(named.tenantId);
    });

    it('refuses a call whose tenant argument and Tenant-Id header disagree, and runs one where they agree', async () => {
      const token = await service.token({ tenants: both });
      const client = await service.client(token, { mode, headers: { 'Tenant-Id': tenantA } });
      const disagree = await whoami(client, { tenant: tenantB });
      assert.equal(disagree.isError, true);
      assert.match(textOf(disagree), /different tenant/);
      const agree = await whoami(client, { tenant: tenantA });
      assert.equal(agree.isError, undefined);
      // The header alone picks the tenant too.
      const viaHeader = parsed(await whoami(client)) as { tenantId: string };
      assert.equal(viaHeader.tenantId, (parsed(agree) as { tenantId: string }).tenantId);
    });

    it('accepts a tenant argument in uppercase, as the Tenant-Id header does, and runs in the same tenant', async () => {
      const client = await service.client(await service.token({ tenants: both, defaultTenant: undefined }), { mode });
      const lower = parsed(await whoami(client, { tenant: tenantB })) as { tenantId: string };
      const upper = parsed(await whoami(client, { tenant: tenantB.toUpperCase() })) as { tenantId: string };
      assert.equal(upper.tenantId, lower.tenantId);
      const viaHeader = await service.client(await service.token({ tenants: both, defaultTenant: undefined }), { mode, headers: { 'Tenant-Id': tenantB.toUpperCase() } });
      assert.equal((parsed(await whoami(viaHeader)) as { tenantId: string }).tenantId, lower.tenantId);
    });

    it('refuses a tenant argument that the token does not list, is malformed or is not text', async () => {
      const client = await service.client(await service.token({ tenants: both }), { mode });
      await refusesBadTenants(client);
    });

    it('still checks the other arguments of a call that names a tenant', async () => {
      const client = await service.client(await service.token({ tenants: both }), { mode });
      for (const args of [{ name: 'x', zzz: 1 }, { name: 7 }]) {
        const refused = await client.callTool({ name: 'addShelf', arguments: { ...args, tenant: tenantA } });
        assert.equal(refused.isError, true);
        assert.match(textOf(refused), /Input validation error/);
      }
    });

    it('lets a caller in several tenants with no default use the Tenant-Id header instead', async () => {
      const client = await service.client(await service.token({ tenants: both, defaultTenant: undefined }), { mode, headers: { 'Tenant-Id': tenantB } });
      assert.equal(parsed(await client.callTool({ name: 'adminReport', arguments: {} })), 'all good');
    });

    it('never picks the one tenant left for a call that names none, when another was dropped for being listed twice', async () => {
      const twice = newWireId();
      const token = await service.token({ tenants: { [twice]: ['MEMBER'], [twice.toUpperCase()]: ['MEMBER'], [tenantB]: ['MEMBER'] }, defaultTenant: undefined });
      const client = await service.client(token, { mode });
      const { tools } = await client.listTools();
      assert.deepEqual((tools[0]!.inputSchema.properties!['tenant'] as { examples: string[] }).examples, [tenantB]);
      const none = await whoami(client);
      assert.equal(none.isError, true);
      assert.match(textOf(none), /name one/);
      assert.equal((await whoami(client, { tenant: tenantB })).isError, undefined);
      assert.equal((await whoami(client, { tenant: twice })).isError, true, 'the tenant listed twice is not listed');
    });

    it('gives no tenant argument when a tenant is listed twice but the header or a default picks the one left', async () => {
      const twice = newWireId();
      const tenants = { [twice]: ['MEMBER'], [twice.toUpperCase()]: ['MEMBER'], [tenantB]: ['MEMBER'] };
      for (const [defaultTenant, headers] of [[undefined, { 'Tenant-Id': tenantB }], [tenantB, {}]] as const) {
        const client = await service.client(await service.token({ tenants, defaultTenant }), { mode, headers });
        const { tools } = await client.listTools();
        assert.ok(tools.length > 0);
        assert.ok(tools.every((t) => !('tenant' in (t.inputSchema.properties ?? {}))));
        assert.equal((await whoami(client)).isError, undefined);
        assert.equal((await whoami(client, { tenant: twice })).isError, true);
      }
    });

    it('gives a caller in one tenant no tenant argument, marked as the default or not, or named in the header', async () => {
      for (const [defaultTenant, headers] of [[tenantA, {}], [undefined, {}], [undefined, { 'Tenant-Id': tenantA }]] as const) {
        const client = await service.client(await service.token({ defaultTenant }), { mode, headers });
        const { tools } = await client.listTools();
        assert.ok(tools.length > 0);
        assert.ok(tools.every((t) => !('tenant' in (t.inputSchema.properties ?? {}))));
        assert.ok((parsed(await whoami(client)) as { tenantId: string }).tenantId);
      }
    });

    it('refuses a tenant argument from a caller in one tenant, whichever it names, and runs nothing', async () => {
      const client = await service.client(await service.token(), { mode });
      const withHeader = await service.client(await service.token(), { mode, headers: { 'Tenant-Id': tenantA } });
      const superuser = service.db.connect(ROLES.superuser);
      await refusesBadTenants(client);
      for (const c of [client, withHeader]) {
        for (const tenant of [tenantA, tenantA.toUpperCase(), tenantB]) {
          const refused = await c.callTool({ name: 'addShelf', arguments: { name: `Never ${mode}`, tenant } });
          assert.equal(refused.isError, true, tenant);
          if (tenant !== tenantB) assert.match(textOf(refused), /takes no tenant argument for you: you have one tenant/);
        }
      }
      assert.equal(textOf(await whoami(client, { tenant: tenantB })), 'Not allowed: the token does not list the caller in that tenant.');
      assert.match(textOf(await whoami(withHeader, { tenant: tenantB })), /different tenant/);
      const [row] = await superuser`select count(*)::int n from shelf where name = ${`Never ${mode}`}`;
      assert.equal(row!.n, 0);
    });

    it('challenges a one-tenant caller without the scope who names their own tenant, before the argument is refused', async () => {
      const statuses: number[] = [];
      const record: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        statuses.push(res.status);
        return res;
      };
      const client = await service.client(await service.token({ scopes: [READ] }), { mode, fetch: record });
      await assert.rejects(client.callTool({ name: 'addShelf', arguments: { name: 'x', tenant: tenantA } }));
      assert.ok(statuses.includes(403));
      // Someone else's tenant can't run whatever the scope: a tool error, as for a caller in several.
      const other = await client.callTool({ name: 'addShelf', arguments: { name: 'x', tenant: tenantB } });
      assert.equal(other.isError, true);
    });
  });
}
