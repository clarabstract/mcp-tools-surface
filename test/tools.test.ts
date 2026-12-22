// Tools through a real MCP client from the SDK, over HTTP, against a real
// runner on Postgres: in the 2025 era (the client's default, served by the
// SDK's stateless fallback) and in the 2026-07-28 era.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { newWireId, parsed, startService, tenantA, textOf, type TestService } from './support/service.ts';

for (const mode of ['legacy', 'modern'] as const) {
  describe(`tools (${mode} negotiation)`, () => {
    let service: TestService;
    before(async () => {
      service = await startService(`tools_${mode}`);
    });
    after(async () => {
      await service.close();
    });
    const clientFor = (token: string) => service.client(token, { mode });

    it("serves one tool per operation, named after it, with its description and hints, and the schema's description as instructions", async () => {
      const client = await clientFor(await service.token());
      assert.equal(client.getInstructions(), 'Keeps a household\'s books and films on shelves. A test service for the MCP surface.');
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.deepEqual(
        [...byName.keys()].sort(),
        ['addItem', 'addItemThenThrow', 'addShelf', 'adminReport', 'item', 'items', 'markSeen', 'noTags', 'removeItem', 'whoami'],
      );
      assert.equal(byName.get('items')!.description, 'Every item in the household.');
      assert.deepEqual(byName.get('items')!.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true });
      assert.deepEqual(byName.get('addItem')!.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false });
      assert.deepEqual(byName.get('removeItem')!.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false });
      assert.deepEqual(byName.get('markSeen')!.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    });

    it("gives each tool an input schema of the operation's arguments, written out in full, and the tenant argument", async () => {
      const client = await clientFor(await service.token());
      const { tools } = await client.listTools();
      const ID = { type: 'string', description: 'An ID: 26 Crockford base32 characters, such as "01jdq8m2k4t9v6x3c5b7n0p2r4".' };
      for (const tool of tools) {
        const tenant = tool.inputSchema.properties!['tenant'] as { type: string; examples: string[] };
        assert.equal(tenant.type, 'string', `${tool.name} takes a tenant, even for a caller in one`);
        assert.deepEqual(tenant.examples, [tenantA]);
        assert.ok(!(tool.inputSchema.required ?? []).includes('tenant'));
        delete tool.inputSchema.properties!['tenant'];
      }
      const addItem = tools.find((t) => t.name === 'addItem')!;
      const key = addItem.inputSchema.properties!['idempotencyKey'] as { description?: string };
      delete key.description;
      assert.deepEqual(addItem.inputSchema, {
        type: 'object',
        properties: {
          item: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              kind: { type: 'string', enum: ['BOOK', 'FILM'] },
              addedOn: { type: 'string', format: 'date', description: 'A date, YYYY-MM-DD.' },
              price: {
                anyOf: [{ type: 'string', description: 'A plain decimal number written as a string, with no exponent, such as "12.50".' }, { type: 'null' }],
              },
            },
            required: ['title', 'kind', 'addedOn'],
            additionalProperties: false,
          },
          shelfId: { anyOf: [ID, { type: 'null' }] },
          idempotencyKey: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        },
        required: ['item'],
        additionalProperties: false,
      });
      assert.ok(!JSON.stringify(tools).includes('$ref'));
      // Queries and idempotent mutations take no key.
      const whoami = tools.find((t) => t.name === 'whoami')!;
      assert.deepEqual(whoami.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
      assert.ok(!('idempotencyKey' in (tools.find((t) => t.name === 'markSeen')!.inputSchema.properties ?? {})));
    });

    it('runs the operation and returns its generated response, with a link as the bare ID and wire forms', async () => {
      const client = await clientFor(await service.token());
      const shelf = parsed(await client.callTool({ name: 'addShelf', arguments: { name: 'Hall' } })) as { id: string; name: string };
      assert.match(shelf.id, /^[0-9a-hjkmnp-tv-z]{26}$/);
      assert.equal(shelf.name, 'Hall');
      const added = await client.callTool({
        name: 'addItem',
        arguments: { item: { title: `Dune ${mode}`, kind: 'BOOK', addedOn: '2026-03-01', price: '+012.50' }, shelfId: shelf.id.toUpperCase() },
      });
      assert.equal(added.isError, undefined, textOf(added));
      const { item, errors } = parsed(added) as { item: Record<string, unknown>; errors: unknown[] };
      assert.deepEqual(errors, []);
      assert.deepEqual({ ...item, id: undefined }, { id: undefined, title: `Dune ${mode}`, kind: 'BOOK', shelf: shelf.id, addedOn: '2026-03-01', price: '12.50' });
      const one = parsed(await client.callTool({ name: 'item', arguments: { id: item.id } }));
      assert.deepEqual(one, item);
      const all = parsed(await client.callTool({ name: 'items', arguments: {} })) as unknown[];
      assert.ok(all.some((i) => (i as { id: string }).id === item.id));
    });

    it('answers a declared error as a tool error holding its type name and fields', async () => {
      const client = await clientFor(await service.token());
      const args = { item: { title: `Taken ${mode}`, kind: 'FILM', addedOn: '2026-03-01' } };
      const first = parsed(await client.callTool({ name: 'addItem', arguments: args })) as { item: { id: string } };
      const again = await client.callTool({ name: 'addItem', arguments: args });
      assert.equal(again.isError, true);
      const body = parsed(again) as { item: null; errors: { __typename: string; message: string; item: { id: string; shelf: unknown } }[] };
      assert.equal(body.item, null);
      assert.equal(body.errors[0]!.__typename, 'TitleTaken');
      assert.equal(body.errors[0]!.message, 'An item with that title exists.');
      assert.equal(body.errors[0]!.item.id, first.item.id);
      assert.equal(body.errors[0]!.item.shelf, null);
      const gone = await client.callTool({ name: 'removeItem', arguments: { id: newWireId() } });
      assert.equal(gone.isError, true);
      assert.equal((parsed(gone) as { errors: { __typename: string }[] }).errors[0]!.__typename, 'NotFound');
    });

    it("answers a query for one record that finds none with the framework's NotFound", async () => {
      const client = await clientFor(await service.token());
      const result = await client.callTool({ name: 'item', arguments: { id: newWireId() } });
      assert.equal(result.isError, true);
      assert.equal((parsed(result) as { __typename: string }).__typename, 'NotFound');
    });

    it('answers a null result that is not an entity as a successful null, not as not found', async () => {
      const client = await clientFor(await service.token());
      const result = await client.callTool({ name: 'noTags', arguments: {} });
      assert.equal(result.isError, undefined, textOf(result));
      assert.equal(parsed(result), null);
    });

    it('refuses malformed values and unknown arguments as tool errors, before anything runs', async () => {
      const client = await clientFor(await service.token());
      const malformedId = await client.callTool({ name: 'item', arguments: { id: 'not-an-id' } });
      assert.equal(malformedId.isError, true);
      const badDate = await client.callTool({ name: 'addItem', arguments: { item: { title: `Bad date ${mode}`, kind: 'BOOK', addedOn: '2026-02-30' } } });
      assert.equal(badDate.isError, true);
      const badDecimal = await client.callTool({ name: 'addItem', arguments: { item: { title: `Bad price ${mode}`, kind: 'BOOK', addedOn: '2026-02-01', price: '1e3' } } });
      assert.equal(badDecimal.isError, true);
      assert.match(textOf(badDecimal), /Decimal/);
      const unknown = await client.callTool({ name: 'whoami', arguments: { nope: 1 } });
      assert.equal(unknown.isError, true);
      const items = parsed(await client.callTool({ name: 'items', arguments: {} })) as { title: string }[];
      assert.ok(!items.some((i) => i.title.startsWith('Bad ')));
    });

    it('refuses a caller without one of the roles an operation allows, as a tool error', async () => {
      const client = await clientFor(await service.token());
      const result = await client.callTool({ name: 'adminReport', arguments: {} });
      assert.equal(result.isError, true);
      const admin = await clientFor(await service.token({ tenants: { [tenantA]: ['ADMIN'] } }));
      assert.equal(parsed(await admin.callTool({ name: 'adminReport', arguments: {} })), 'all good');
    });

    it('masks an unexpected failure, keeps nothing it wrote, and logs the cause', async () => {
      const client = await clientFor(await service.token());
      const title = `Thrown ${mode}`;
      const result = await client.callTool({ name: 'addItemThenThrow', arguments: { title } });
      assert.equal(result.isError, true);
      assert.equal(textOf(result), 'Unexpected error.');
      assert.ok(!JSON.stringify(result).includes('secret'));
      const items = parsed(await client.callTool({ name: 'items', arguments: {} })) as { title: string }[];
      assert.ok(!items.some((i) => i.title === title));
      const record = service.logs.find((l) => l.level === 'failure' && l.details?.['operation'] === 'addItemThenThrow');
      assert.ok(record, 'the runner logged the failure');
      assert.ok(!JSON.stringify(service.logs).includes('secret'), 'and no message text');
    });

    it('returns the first result to a retry with the same idempotency key, and refuses the key with other arguments', async () => {
      const client = await clientFor(await service.token());
      const key = `key-${mode}`;
      const args = { item: { title: `Keyed ${mode}`, kind: 'BOOK', addedOn: '2026-04-01' }, idempotencyKey: key };
      const first = await client.callTool({ name: 'addItem', arguments: args });
      const again = await client.callTool({ name: 'addItem', arguments: args });
      assert.equal(again.isError, undefined);
      assert.deepEqual(parsed(again), parsed(first));
      const other = await client.callTool({ name: 'addItem', arguments: { ...args, item: { ...args.item, title: `Other ${mode}` } } });
      assert.equal(other.isError, true);
    });

    it('keeps each tenant to its own rows', async () => {
      const other = await clientFor(await service.token({ tenants: { [newWireId()]: ['MEMBER'] } }));
      assert.deepEqual(parsed(await other.callTool({ name: 'items', arguments: {} })), []);
    });
  });
}
