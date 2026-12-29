// The whole path, with nothing faked: the SDK's own client in an older revision
// and pinned to 2026-07-28, jwt-tenant-auth's token check making the host's
// decision, and the real runner on Postgres.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES } from './support/cluster.ts';
import { ask, METADATA_URL } from './support/host.ts';
import { ADMIN, newWireId, parsed, READ, startService, tenantA, tenantB, textOf, WRITE, type TestService } from './support/service.ts';

const both = { [tenantA]: ['MEMBER'], [tenantB]: ['MEMBER', 'GUEST', 'ADMIN'] };

for (const mode of ['legacy', 'modern'] as const) {
  describe(`a service over MCP (${mode})`, () => {
    let service: TestService;
    before(async () => {
      service = await startService(`service_${mode}`);
    });
    after(async () => {
      await service.close();
      assert.deepEqual(service.failures, []);
    });

    const clientFor = async (request: Parameters<TestService['token']>[0] = {}, headers: Record<string, string> = {}) => service.client(await service.token(request), { mode, headers });
    type Client = Awaited<ReturnType<typeof clientFor>>;
    const whoami = async (client: Client, args: Record<string, unknown> = {}) => client.callTool({ name: 'whoami', arguments: args });
    const tenantIn = async (client: Client, args: Record<string, unknown> = {}) => (parsed(await whoami(client, args)) as { tenantId: string }).tenantId;
    const namesFor = async (client: Client) => (await client.listTools()).tools.map(({ name }) => name);

    it('introduces itself, and lists the tools of the roles that count', async () => {
      const client = await clientFor();
      assert.equal(client.getInstructions(), "Keeps a household's books and films on shelves. A test service for the MCP surface.");
      assert.deepEqual(client.getServerVersion(), { name: 'shelf', version: '1' });
      assert.deepEqual(await namesFor(client), ['items', 'item', 'whoami', 'echo', 'noTags', 'addShelf', 'addItem', 'removeItem', 'markSeen', 'addItemThenThrow']);
      assert.deepEqual(await namesFor(await clientFor({ tenants: { [tenantA]: ['ADMIN'] } })), []);
      assert.deepEqual(await namesFor(await clientFor({ tenants: { [tenantA]: ['CHAT', 'ADMIN'] }, scopes: [READ, ADMIN] })), ['whoami', 'digest']);
    });

    it('runs an operation and returns its result, with a link as the bare ID', async () => {
      const client = await clientFor();
      const shelf = parsed(await client.callTool({ name: 'addShelf', arguments: { name: 'Hall' } })) as { id: string; name: string };
      assert.match(shelf.id, /^[0-9a-hjkmnp-tv-z]{26}$/);
      const added = await client.callTool({
        name: 'addItem',
        arguments: { item: { title: `Dune ${mode}`, kind: 'BOOK', addedOn: '2026-03-01', price: '+012.50' }, shelfId: shelf.id.toUpperCase() },
      });
      assert.equal(added.isError, undefined, textOf(added));
      const { item, errors } = parsed(added) as { item: Record<string, unknown>; errors: unknown[] };
      assert.deepEqual(errors, []);
      assert.deepEqual(item, { id: item['id'], title: `Dune ${mode}`, kind: 'BOOK', shelf: shelf.id, addedOn: '2026-03-01', price: '12.50' });
      assert.deepEqual(parsed(await client.callTool({ name: 'item', arguments: { id: item['id'] } })), item);
    });

    it('passes every scalar on', async () => {
      const client = await clientFor();
      const values = { day: '2026-02-01', at: '2026-02-01T10:00:00Z', amount: '1.50', most: '2', code: '978', after: 'opaque' };
      const seen = JSON.parse(parsed(await client.callTool({ name: 'echo', arguments: { id: newWireId(), ...values } })) as string);
      assert.deepEqual({ ...seen, id: undefined }, { ...values, id: undefined, kind: 'BOOK' });
    });

    it('gives a declared error, a record that is not there and a null result their own forms', async () => {
      const client = await clientFor();
      const args = { item: { title: `Taken ${mode}`, kind: 'FILM', addedOn: '2026-03-01' } };
      const first = parsed(await client.callTool({ name: 'addItem', arguments: args })) as { item: { id: string } };
      const again = await client.callTool({ name: 'addItem', arguments: args });
      assert.equal(again.isError, true);
      const body = parsed(again) as { item: null; errors: { __typename: string; message: string; item: { id: string } }[] };
      assert.equal(body.item, null);
      assert.deepEqual([body.errors[0]!.__typename, body.errors[0]!.message, body.errors[0]!.item.id], ['TitleTaken', 'An item with that title exists.', first.item.id]);

      const removed = await client.callTool({ name: 'removeItem', arguments: { id: newWireId() } });
      assert.equal(removed.isError, true);
      assert.equal((parsed(removed) as { errors: { __typename: string }[] }).errors[0]!.__typename, 'NotFound');
      const item = await client.callTool({ name: 'item', arguments: { id: newWireId() } });
      assert.equal(item.isError, true);
      assert.equal((parsed(item) as { __typename: string }).__typename, 'NotFound');
      const none = await client.callTool({ name: 'noTags', arguments: {} });
      assert.deepEqual([none.isError, parsed(none)], [undefined, null]);
    });

    it('refuses values that are malformed, or that only the runner can tell are', async () => {
      const client = await clientFor();
      for (const [name, args] of [
        ['whoami', { nope: 1 }],
        ['item', { id: 'not-an-id' }],
        ['addItem', { item: { title: `Bad ${mode}`, kind: 'BOOK', addedOn: '2026-02-30' } }],
        ['addItem', { item: { title: `Bad ${mode}`, kind: 'BOOK', addedOn: '2026-02-01', price: '1e3' } }],
      ] as const) {
        assert.equal((await client.callTool({ name, arguments: args })).isError, true, name);
      }
      const items = parsed(await client.callTool({ name: 'items', arguments: {} })) as { title: string }[];
      assert.ok(!items.some(({ title }) => title.startsWith('Bad ')));
    });

    it('leaves a failure inside the runner to the runner: masked here, logged there, and nothing kept', async () => {
      const client = await clientFor();
      const result = await client.callTool({ name: 'addItemThenThrow', arguments: { title: `Thrown ${mode}` } });
      assert.deepEqual([result.isError, textOf(result)], [true, 'Unexpected error.']);
      const items = parsed(await client.callTool({ name: 'items', arguments: {} })) as { title: string }[];
      assert.ok(!items.some(({ title }) => title === `Thrown ${mode}`));
      assert.ok(service.logs.some(({ level, details }) => level === 'failure' && details?.['operation'] === 'addItemThenThrow'));
      assert.deepEqual(service.failures, []);
    });

    it('returns the first result to a retry with the same idempotency key', async () => {
      const client = await clientFor();
      const args = { name: `Keyed ${mode}`, idempotencyKey: `key-${mode}` };
      const first = parsed(await client.callTool({ name: 'addShelf', arguments: args }));
      assert.deepEqual(parsed(await client.callTool({ name: 'addShelf', arguments: args })), first);
      assert.equal((await client.callTool({ name: 'addShelf', arguments: { ...args, name: 'Other' } })).isError, true);
    });

    it('lets the runner refuse a tool that was not shown, and run it for a role only the admin scope lets count', async () => {
      const member = await clientFor();
      assert.equal((await member.callTool({ name: 'guestBook', arguments: {} })).isError, true);
      const owner = { tenants: { [tenantA]: ['ADMIN'] } };
      assert.equal((await (await clientFor(owner)).callTool({ name: 'guestBook', arguments: {} })).isError, true);
      const admin = await clientFor({ ...owner, scopes: [READ, WRITE, ADMIN] });
      assert.deepEqual(await namesFor(admin), []);
      assert.equal(parsed(await admin.callTool({ name: 'guestBook', arguments: {} })), 'welcome');
      // But what is no tool runs for nobody here.
      await assert.rejects(admin.callTool({ name: 'adminReport', arguments: {} }), (error: { code?: number }) => error.code === -32602);
    });

    it('challenges a call without its scope, and changes nothing', async () => {
      const token = await service.token({ scopes: [READ] });
      const answer = await ask(service.url, 'tools/call', { name: 'addShelf', arguments: { name: `Never ${mode}` } }, mode, { authorization: `Bearer ${token}` });
      assert.equal(answer.status, 403);
      assert.match(answer.headers.get('www-authenticate')!, new RegExp(`^Bearer error="insufficient_scope", .*scope="${WRITE}", resource_metadata="${METADATA_URL}"$`));
      const [row] = await service.db.connect(ROLES.superuser)`select count(*)::int n from shelf where name = ${`Never ${mode}`}`;
      assert.equal(row!['n'], 0);
      assert.equal((await ask(service.url, 'tools/list', {}, mode, { authorization: `Bearer ${token}` })).status, 200);
    });

    it('answers a token that is missing or wrong with the login challenge', async () => {
      const none = await ask(service.url, 'tools/list', {}, mode);
      assert.deepEqual([none.status, none.headers.get('www-authenticate')], [401, `Bearer resource_metadata="${METADATA_URL}"`]);
      const elsewhere = await service.issuer.issueToken({ audience: 'https://elsewhere.example.test/mcp', userId: newWireId(), tenants: { [tenantA]: ['MEMBER'] } });
      for (const token of ['junk', elsewhere, await service.token({ expiresIn: -5 })]) {
        const answer = await ask(service.url, 'tools/list', {}, mode, { authorization: `Bearer ${token}` });
        assert.equal(answer.status, 401);
        assert.match(answer.headers.get('www-authenticate')!, /^Bearer error="invalid_token", error_description="[^"]+", resource_metadata="[^"]+"$/);
      }
      const token = await service.token();
      assert.equal((await ask(service.url, 'tools/list', {}, mode, { authorization: `Bearer ${token}`, 'tenant-id': newWireId() })).status, 403);
      assert.equal((await ask(service.url, 'tools/list', {}, mode, { authorization: `Bearer ${token}`, 'tenant-id': 'junk' })).status, 400);
    });

    it('runs in the tenant a call names, with the roles there, and otherwise in the default', async () => {
      const client = await clientFor({ tenants: both, tenantNames: { [tenantB]: 'Cabin' } });
      const { tools } = await client.listTools();
      assert.ok(tools.some(({ name }) => name === 'guestBook'), 'a role in the other tenant shows it');
      assert.deepEqual((tools[0]!.inputSchema.properties!['tenant'] as { oneOf: unknown }).oneOf, [{ const: tenantA }, { const: tenantB, title: 'Cabin' }]);
      const [inA, inB] = [await tenantIn(client), await tenantIn(client, { tenant: tenantB })];
      assert.notEqual(inA, inB);
      assert.equal(await tenantIn(client, { tenant: tenantA.toUpperCase() }), inA);
      assert.equal((await client.callTool({ name: 'guestBook', arguments: {} })).isError, true);
      assert.equal(parsed(await client.callTool({ name: 'guestBook', arguments: { tenant: tenantB } })), 'welcome');
      const added = await client.callTool({ name: 'addShelf', arguments: { name: `B only ${mode}`, tenant: tenantB } });
      assert.equal(added.isError, undefined, textOf(added));
      const rows = await service.db.connect(ROLES.superuser)`select tenant_id from shelf where name = ${`B only ${mode}`}`;
      assert.deepEqual(rows.map((row) => row['tenant_id']), [inB]);
    });

    it('refuses a tenant that is not listed or malformed, in the words of the token check', async () => {
      for (const tenants of [both, { [tenantA]: ['MEMBER'] }]) {
        const client = await clientFor({ tenants });
        const unlisted = await whoami(client, { tenant: newWireId() });
        assert.deepEqual([unlisted.isError, textOf(unlisted)], [true, 'Not allowed: the token does not list the caller in that tenant.']);
        const malformed = await whoami(client, { tenant: 'junk' });
        assert.equal(malformed.isError, true);
        assert.match(textOf(malformed), /malformed/);
      }
    });

    it('takes a call from a caller with no tenant chosen once it names one', async () => {
      const client = await clientFor({ tenants: both, defaultTenant: undefined });
      assert.ok((await namesFor(client)).includes('guestBook'));
      const unnamed = await whoami(client);
      assert.equal(unnamed.isError, true);
      assert.match(textOf(unnamed), /name the one to run in/);
      assert.ok(await tenantIn(client, { tenant: tenantA }));
    });

    it('keeps to the tenant a Tenant-Id header names, in its list and its calls', async () => {
      const inHeader = await clientFor({ tenants: both }, { 'Tenant-Id': tenantA });
      assert.ok(!(await namesFor(inHeader)).includes('guestBook'));
      const elsewhere = await whoami(inHeader, { tenant: tenantB });
      assert.equal(elsewhere.isError, true);
      assert.match(textOf(elsewhere), /different tenant/);
      assert.equal(await tenantIn(inHeader, { tenant: tenantA }), await tenantIn(inHeader));
    });

    it('never picks the one tenant left when another was listed twice', async () => {
      const twice = newWireId();
      const client = await clientFor({ tenants: { [twice]: ['MEMBER'], [twice.toUpperCase()]: ['MEMBER'], [tenantB]: ['MEMBER'] }, defaultTenant: undefined });
      const { tools } = await client.listTools();
      assert.deepEqual((tools[0]!.inputSchema.properties!['tenant'] as { oneOf: unknown }).oneOf, [{ const: tenantB }]);
      assert.equal((await whoami(client)).isError, true);
      assert.equal((await whoami(client, { tenant: tenantB })).isError, undefined);
      assert.equal((await whoami(client, { tenant: twice })).isError, true);
    });

    it('keeps each tenant to its own rows', async () => {
      const client = await clientFor({ tenants: { [newWireId()]: ['MEMBER'] } });
      assert.deepEqual(parsed(await client.callTool({ name: 'items', arguments: {} })), []);
    });
  });
}
