import { createHash } from 'node:crypto';
import { BSON, MongoClient } from 'mongodb';
import { createDb } from '../src/db/index.js';

const uri = process.env.MONGODB_URI;
const dataDir = process.env.PGLITE_DIR;
const database = process.argv[2];
if (!uri || !dataDir || !database || ['admin', 'config', 'local'].includes(database)) {
  throw new Error('Set MONGODB_URI and PGLITE_DIR, and specify the destination database name.');
}

const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
const source = await createDb({ url: '', dataDir });
let tables;
try {
  tables = await source.tx(async (db) => {
    const { rows: catalog } = await db.query(`
      select c.relname as name, array(
        select a.attname::text
        from pg_index i
        cross join lateral unnest(i.indkey) with ordinality as k(attnum, position)
        join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
        where i.indrelid = c.oid and i.indisprimary and k.position <= i.indnkeyatts
        order by k.position
      ) as keys
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and c.relname not in ('schema_migrations', '_sync_state', '_changes')
      order by c.relname
    `);
    const snapshot = [];
    for (const { name, keys } of catalog) {
      if (!keys.length) throw new Error(`Missing primary key on ${name}.`);
      const { rows } = await db.query(`select * from public.${quote(name)}`);
      const documents = rows.map((row) => {
        const identity = keys.map((key) => row[key]);
        const id = keys.length === 1 ? identity[0] : JSON.stringify(identity);
        return { ...row, _id: id };
      });
      for (const document of documents) {
        if (BSON.calculateObjectSize(document) > 16 * 1024 * 1024) {
          throw new Error(`A document in ${name} exceeds MongoDB's size limit.`);
        }
      }
      snapshot.push({ name, documents });
    }
    if (!snapshot.length) throw new Error('The source has no application tables.');
    return snapshot;
  });
} finally {
  await source.close();
}

// Sort fields for comparison because MongoDB stores _id first.
function digest(document) {
  const entries = Object.entries(document).sort(([left], [right]) => left.localeCompare(right));
  return createHash('sha256').update(BSON.serialize(Object.fromEntries(entries))).digest('hex');
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 12_000 });
try {
  const target = client.db(database);
  const existing = new Set((await target.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name));
  if ([...existing].some((name) => !tables.some((table) => table.name === name))) {
    throw new Error('The destination contains collections outside this migration.');
  }
  const pending = [];
  for (const { name, documents } of tables) {
    const expected = new Map(documents.map((document) => [document._id, digest(document)]));
    const collection = target.collection(name);
    if (existing.has(name)) {
      for await (const document of collection.find()) {
        if (expected.get(document._id) !== digest(document)) {
          throw new Error(`Destination data differs from the source in ${name}.`);
        }
        expected.delete(document._id);
      }
    }
    pending.push({ name, documents: documents.filter((document) => expected.has(document._id)) });
  }
  for (const { name, documents } of pending) {
    if (!existing.has(name)) await target.createCollection(name);
    for (let offset = 0; offset < documents.length; offset += 500) {
      await target.collection(name).insertMany(documents.slice(offset, offset + 500));
    }
  }
  let total = 0;
  for (const { name, documents } of tables) {
    const expected = new Map(documents.map((document) => [document._id, digest(document)]));
    for await (const document of target.collection(name).find()) {
      if (expected.get(document._id) !== digest(document)) throw new Error(`Verification failed for ${name}.`);
      expected.delete(document._id);
    }
    if (expected.size) throw new Error(`Documents are missing from ${name}.`);
    total += documents.length;
  }
  console.log(`Verified ${total} documents across ${tables.length} collections in ${database}.`);
} finally {
  await client.close();
}
