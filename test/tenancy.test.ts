// Choosing a tenant over MCP: the tenant argument for a caller in several
// tenants, the Tenant-Id header, and the two disagreeing.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { newWireId } from 'graphql-command-runner';
import { parsed, startService, tenantA, tenantB, textOf, type TestService } from './support/service.ts';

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

    it('gives every tool an optional tenant argument, one of the tenants the token lists, for a caller in several', async () => {
      const client = await service.client(await service.token({ tenants: both }), { mode });
      const { tools } = await client.listTools();
      for (const tool of tools) {
        assert.deepEqual(tool.inputSchema.properties!['tenant'], {
          type: 'string',
          examples: [tenantA, tenantB],
          description: `The tenant to run in, one of yours: ${tenantA}, ${tenantB}. Without it the call runs in your default tenant.`,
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
      // Rows written in one tenant are not seen from the other.
      await client.callTool({ name: 'addShelf', arguments: { name: 'B only', tenant: tenantB } });
      const shelvesB = parsed(await client.callTool({ name: 'items', arguments: { tenant: tenantB } }));
      assert.deepEqual(shelvesB, []);
    });

    it('lists tools for a caller in several tenants with no default, and refuses a call that names none as bad input', async () => {
      const client = await service.client(await service.token({ tenants: both, defaultTenant: undefined }), { mode });
      const { tools } = await client.listTools();
      assert.ok(tools.every((t) => t.inputSchema.properties!['tenant']));
      const none = await whoami(client);
      assert.equal(none.isError, true);
      assert.match(textOf(none), /several tenants/);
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

    it('refuses a tenant argument the token does not list', async () => {
      const client = await service.client(await service.token({ tenants: both }), { mode });
      const result = await whoami(client, { tenant: newWireId() });
      assert.equal(result.isError, true);
    });

    it('lets a caller in several tenants with no default use the Tenant-Id header instead', async () => {
      const client = await service.client(await service.token({ tenants: both, defaultTenant: undefined }), { mode, headers: { 'Tenant-Id': tenantB } });
      assert.equal(parsed(await client.callTool({ name: 'adminReport', arguments: {} })), 'all good');
    });
  });
}
