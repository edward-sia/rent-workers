import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { check, digest, entities, metadata, names, normalize, recordSchema } from './rental-snapshot';
import type { Name, Records, Schema } from './rental-snapshot';

export const stagingBase = 'appzRYFa1yW5pQDEW';
export const deferredFields: Record<Name, string[]> = {
  Properties: ['Council', 'Max Residents', 'Status'],
  Tenants: ['Phone', 'Emergency Contact', 'Languages', 'ID_Documents'],
  Rooms: ['Notes'],
  Tenancies: ['Bond', 'Notes'],
  Charges: ['Notes'],
  Payments: ['Receipt', 'Incoming_Transactions'],
  'Rent Changes': [],
};

type Reader = (path: string) => Promise<unknown>;
const page = z.object({ records: z.array(recordSchema), offset: z.string().min(1).optional() });
const shape = z
  .object({
    version: z.literal(1),
    source: z.literal(stagingBase),
    capturedAt: z.string().datetime(),
    day: z.string().date(),
    schema: z.array(metadata),
    records: z.record(z.array(recordSchema)),
    manifest: z
      .object({
        tables: z.record(z.object({ count: z.number().int(), checksum: z.string() }).strict()),
        schemaHash: z.string(),
      })
      .strict(),
    checksum: z.string(),
  })
  .strict();
export type Snapshot = Omit<z.infer<typeof shape>, 'records' | 'manifest'> & {
  records: Records;
  manifest: { schemaHash: string; tables: Record<Name, { count: number; checksum: string }> };
};
const compare = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const dayOf = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Australia/Melbourne', year: 'numeric', month: '2-digit', day: '2-digit',
}).format;

function includedFields(name: Name) {
  return [...Object.keys(entities[name].fields), ...entities[name].derived];
}

function supportedRecords(name: Name, records: Records[Name]) {
  const included = includedFields(name);
  return records.map(({ fields, ...record }) => {
    const selected: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (deferredFields[name].includes(key)) continue;
      check(included.includes(key), 'unexpected field');
      selected[key] = value;
    }
    return { ...record, fields: selected };
  });
}

function verifySchema(schema: Schema) {
  check(new Set(schema.map((t) => t.id)).size === schema.length, 'schema');
  for (const name of names) {
    const tables = schema.filter((t) => t.name === name);
    check(tables.length === 1, 'schema');
    const fields = tables[0]!.fields.map((f) => f.name);
    const included = includedFields(name);
    check(new Set(fields).size === fields.length, 'schema');
    for (const key of included) check(fields.includes(key), 'schema');
    for (const f of tables[0]!.fields) {
      if (deferredFields[name].includes(f.name)) continue;
      check(included.includes(f.name), 'schema');
      const kind = entities[name].fields[f.name]?.[1];
      const link = (kind ?? f.name) as Name;
      if (names.includes(link)) {
        const target = schema.find((t) => t.name === link);
        check(
          f.type === 'multipleRecordLinks' &&
            target &&
            (f.options as { linkedTableId?: string })?.linkedTableId === target.id,
          'schema link',
        );
      } else if (kind === 'cents' || kind === 'day')
        check(['currency', 'number'].includes(f.type), 'schema amount');
      else if (kind === 'utility') check(f.type === 'singleLineText', 'schema utility');
      else if (kind === 'date') check(f.type === 'date', 'schema date');
      else if (kind)
        check(
          ['singleLineText', 'multilineText', 'singleSelect', 'formula', 'richText'].includes(f.type),
          'schema text',
        );
      else if (entities[name].derived.includes(f.name))
        check(
          ['formula', 'rollup', 'currency', 'number', 'singleSelect'].includes(f.type),
          'schema calculation',
        );
    }
  }
}

async function scan(read: Reader) {
  const schema = z
    .object({ tables: z.array(metadata) })
    .parse(await read('/meta/bases/' + stagingBase + '/tables'))
    .tables.sort(compare);
  verifySchema(schema);
  const records = {} as Records;
  const selected: Schema = [];
  for (const name of names) {
    const table = schema.find((t) => t.name === name)!;
    const fields = includedFields(name);
    const params = new URLSearchParams({ pageSize: '100' });
    for (const field of fields) params.append('fields[]', field);
    selected.push({
      id: table.id,
      name,
      fields: table.fields.filter((f) => fields.includes(f.name)),
    });
    const seen = new Set<string>();
    let offset: string | undefined;
    const rows = [];
    do {
      if (offset) params.set('offset', offset);
      const part = page.parse(await read(`/${stagingBase}/${table.id}?${params}`));
      rows.push(...supportedRecords(name, part.records));
      offset = part.offset;
      if (offset) {
        check(!seen.has(offset), 'pagination');
        seen.add(offset);
      }
    } while (offset);
    records[name] = rows.sort(compare);
  }
  return { schema: selected, records };
}

export async function verifyFresh(snapshot: Snapshot, read: Reader, now = new Date()) {
  validateSnapshot(snapshot, now);
  const current = await capture(stagingBase, read, now);
  check(
    snapshot.day === current.day && digest(snapshot.manifest) === digest(current.manifest),
    'source changed',
  );
}

function manifest(schema: Schema, records: Records): Snapshot['manifest'] {
  const tables = {} as Snapshot['manifest']['tables'];
  for (const n of names) tables[n] = { count: records[n].length, checksum: digest(records[n]) };
  return { schemaHash: digest(schema), tables };
}

export async function capture(base: string, read: Reader, now = new Date()): Promise<Snapshot> {
  check(base === stagingBase, 'source');
  const first = await scan(read),
    second = await scan(read);
  check(digest(first) === digest(second), 'unstable snapshot');
  const content = {
    version: 1 as const,
    source: stagingBase as typeof stagingBase,
    capturedAt: now.toISOString(),
    day: dayOf(now),
    ...first,
    manifest: manifest(first.schema, first.records),
  };
  return { ...content, checksum: digest(content) };
}

export function validateSnapshot(data: unknown, now = new Date()) {
  const parsed = shape.safeParse(data);
  check(parsed.success, 'format');
  const { checksum, ...bundle } = parsed.data;
  const elapsed = now.getTime() - Date.parse(bundle.capturedAt);
  check(
    elapsed >= 0 && elapsed <= 24 * 3600000 && bundle.day === dayOf(new Date(bundle.capturedAt)),
    'stale',
  );
  check(digest(bundle) === checksum, 'checksum');
  verifySchema(bundle.schema);
  check(
    Object.keys(bundle.records).length === names.length &&
      names.every((n) => Object.hasOwn(bundle.records, n)),
    'tables',
  );
  const records = bundle.records as Records;
  check(digest(manifest(bundle.schema, records)) === digest(bundle.manifest), 'manifest');
  for (const name of names) records[name] = supportedRecords(name, records[name]);
  return normalize(records, bundle.day);
}

const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
export function privateDirectory(path: string) {
  const dir = realpathSync(path);
  check(dir !== root && !dir.startsWith(root + '/') && dir === resolve(path), 'private directory');
  const stat = lstatSync(dir);
  check(
    stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(),
    'private directory',
  );
  return dir;
}
export function readSnapshot(file: string): Snapshot {
  privateDirectory(dirname(file));
  const stat = lstatSync(file);
  check(stat.isFile() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(), 'private file');
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function mainScript(url: string) {
  return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(url);
}
export function reportFailure() {
  console.error('Rental rehearsal failed. No record details published.');
  process.exitCode = 1;
}

async function exportFile() {
  const [base, file, action, ...extra] = process.argv.slice(2);
  const token = process.env.STAGING_RENT_READ_TOKEN;
  check(
    base === stagingBase && file && token && !extra.length && (!action || action === '--verify-fresh'),
    'configuration',
  );
  privateDirectory(dirname(file));
  const read: Reader = async (path) => {
    await delay(240);
    const res = await fetch('https://api.airtable.com/v0' + path, {
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(15000),
    });
    check(res.ok, 'source unavailable');
    return res.json();
  };
  if (action === '--verify-fresh') {
    await verifyFresh(readSnapshot(file), read);
    console.log(JSON.stringify({ fresh: true }));
    return;
  }
  const snapshot = await capture(base, read);
  writeFileSync(file, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
  console.log(
    JSON.stringify({
      tables: names.length,
      rows: names.reduce((sum, n) => sum + snapshot.records[n].length, 0),
    }),
  );
}
if (mainScript(import.meta.url)) exportFile().catch(reportFailure);
