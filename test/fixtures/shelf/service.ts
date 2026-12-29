// Handlers and tables for the shelf test service. Handlers never name the
// tenant: the tables' defaults and policies supply it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TransactionSql } from 'postgres';
import { newId, type Handler, type ServiceDefinition } from 'graphql-command-runner';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The shelf service, as its author writes it: its schema and entity specs. */
export function shelfDefinition(): ServiceDefinition {
  const entities = path.join(here, 'entities');
  return {
    name: 'shelf',
    schema: fs.readFileSync(path.join(here, 'schema.graphql'), 'utf8'),
    entitySpecs: fs.readdirSync(entities).map((file) => fs.readFileSync(path.join(entities, file), 'utf8')),
  };
}

const walled = (table: string, serviceLogin: string) => `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON ${table} AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON ${table} USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${serviceLogin};
`;

export function shelfTables(serviceLogin: string): string {
  return `
CREATE TABLE shelf (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE item (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  title text NOT NULL,
  kind text NOT NULL,
  shelf_id uuid,
  added_on date NOT NULL,
  price numeric,
  seen boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT item_title_key UNIQUE (tenant_id, title),
  FOREIGN KEY (tenant_id, shelf_id) REFERENCES shelf (tenant_id, id)
);
${walled('shelf', serviceLogin)}
${walled('item', serviceLogin)}
`;
}

interface ItemRow {
  id: string;
  title: string;
  kind: string;
  shelf_id: string | null;
  shelf_name: string | null;
  added_on: Date;
  price: string | null;
}

const COLUMNS = 'id, title, kind, shelf_id, (select s.name from shelf s where s.id = shelf_id) as shelf_name, added_on, price';

const toItem = (row: ItemRow) => ({
  id: row.id,
  title: row.title,
  kind: row.kind.toUpperCase(),
  shelf: row.shelf_id ? { id: row.shelf_id, name: row.shelf_name } : null,
  addedOn: row.added_on,
  price: row.price,
});

interface NewItem {
  title: string;
  kind: string;
  addedOn: string;
  price?: string | null;
}

async function insertItem(tx: TransactionSql, item: NewItem, shelfId: string | null) {
  const [row] = await tx.unsafe<ItemRow[]>(
    `insert into item (id, title, kind, shelf_id, added_on, price) values ($1, $2, $3, $4, $5, $6)
     on conflict do nothing returning ${COLUMNS}`,
    [newId(), item.title, item.kind.toLowerCase(), shelfId, item.addedOn, item.price ?? null],
  );
  return row;
}

export const handlers: Record<string, Handler> = {
  async items({ tx }) {
    const rows = await tx.unsafe<ItemRow[]>(`select ${COLUMNS} from item order by id`);
    return rows.map(toItem);
  },
  async item({ tx, args }) {
    const [row] = await tx.unsafe<ItemRow[]>(`select ${COLUMNS} from item where id = $1`, [args.id]);
    return row ? toItem(row) : null;
  },
  async whoami({ tx }) {
    const [row] = await tx`select current_setting('app.tenant_id') t, current_setting('app.user_id') u, current_setting('app.roles') r`;
    return { tenantId: row!.t, userId: row!.u, roles: row!.r };
  },
  digest() {
    return 'three books';
  },
  guestBook() {
    return 'welcome';
  },
  echo({ args }) {
    return JSON.stringify(args);
  },
  adminReport() {
    return 'all good';
  },
  noTags() {
    return null;
  },
  async addShelf({ tx, args }) {
    const [row] = await tx`insert into shelf (id, name) values (${newId()}, ${args.name}) returning id, name`;
    return row;
  },
  async addItem({ tx, args }) {
    const row = await insertItem(tx, args.item, args.shelfId ?? null);
    if (row) return { item: toItem(row) };
    const [existing] = await tx.unsafe<ItemRow[]>(`select ${COLUMNS} from item where title = $1`, [args.item.title]);
    return { item: null, errors: [{ __typename: 'TitleTaken', message: 'An item with that title exists.', item: toItem(existing!) }] };
  },
  async removeItem({ tx, args }) {
    const deleted = await tx`delete from item where id = ${args.id}`;
    if (deleted.count === 0) return { id: null, errors: [{ __typename: 'NotFound', message: 'No item has that ID.' }] };
    return { id: args.id };
  },
  async markSeen({ tx, args }) {
    const updated = await tx`update item set seen = true where id = ${args.id}`;
    if (updated.count === 0) return { id: null, errors: [{ __typename: 'NotFound', message: 'No item has that ID.' }] };
    return { id: args.id };
  },
  async addItemThenThrow({ tx, args }) {
    await insertItem(tx, { title: args.title, kind: 'BOOK', addedOn: '2026-01-01' }, null);
    throw new Error('secret internal detail: /srv/app/handler.ts line 42');
  },
};
