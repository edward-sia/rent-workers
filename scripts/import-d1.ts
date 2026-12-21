import type { D1Database } from '@cloudflare/workers-types';
import { readD1Migrations } from '@cloudflare/vitest-pool-workers/config';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, entities, type Entry } from './rental-snapshot';
import { preflight } from './rental-checks';
import { reconcile } from './reconcile-databases';
import { mainScript, readSnapshot, reportFailure, type Snapshot } from './export-rental-data';
import { withRehearsal } from './local-rehearsal';
export { localTarget } from './local-rehearsal';

const migrations = join(dirname(fileURLToPath(import.meta.url)), '../packages/database-d1/migrations');
async function initialize(db: D1Database, key: string) {
  const tables = (
    await db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
      )
      .all<{ name: string }>()
  ).results;
  if (!tables.length) {
    const files = await readD1Migrations(migrations);
    check(files.length === 1 && files[0]!.name === '0001_rental.sql', 'schema version');
    await db.batch([
      ...files[0]!.queries.map((q) => db.prepare(q)),
      db.prepare('UPDATE rental_meta SET version=0'),
      db.prepare(
        'CREATE TABLE rehearsal(singleton INTEGER PRIMARY KEY CHECK(singleton=1), manifest TEXT NOT NULL, cursor INTEGER NOT NULL, sealed INTEGER NOT NULL) STRICT',
      ),
      db.prepare('INSERT INTO rehearsal VALUES(1,?,0,0)').bind(key),
    ]);
  } else
    check(
      tables.some((t) => t.name === 'rehearsal'),
      'non-rehearsal destination',
    );
  const marker = await db
    .prepare('SELECT manifest,cursor,sealed,version FROM rehearsal CROSS JOIN rental_meta')
    .first<{ manifest: string; cursor: number; sealed: number; version: number }>();
  check(marker && marker.manifest === key, 'manifest');
  check(marker.sealed === marker.version && [0, 1].includes(marker.version), 'destination state');
  return marker;
}
function insert(db: D1Database, { name, row }: Entry) {
  const model = entities[name],
    columns = ['id', 'created_at', ...Object.values(model.fields).map(([column]) => column)];
  return db
    .prepare(
      'INSERT INTO ' +
        model.table +
        ' (' +
        columns.join(',') +
        ') VALUES (' +
        columns.map(() => '?').join(',') +
        ')',
    )
    .bind(...columns.map((key) => row[key]));
}

export async function importSnapshot(
  db: D1Database,
  bundle: Snapshot,
  options: { now?: Date; batchSize?: number; afterBatch?: (position: number) => void } = {},
) {
  const now = options.now ?? new Date(),
    size = options.batchSize ?? 32;
  check(Number.isInteger(size) && size >= 1 && size <= 40, 'batch size');
  const { entries } = await preflight(bundle, now);
  const state = await initialize(db, bundle.checksum);
  check(state.cursor >= 0 && state.cursor <= entries.length, 'progress');
  let inserted = 0;
  const guard = () => db.prepare('INSERT INTO write_guard SELECT 0 WHERE changes()<>1');
  for (let cursor = state.cursor; cursor < entries.length; cursor += size) {
    const part = entries.slice(cursor, cursor + size);
    await db.batch([
      db
        .prepare('UPDATE rehearsal SET cursor=cursor+? WHERE manifest=? AND cursor=? AND sealed=0')
        .bind(part.length, bundle.checksum, cursor),
      guard(),
      ...part.map((entry) => insert(db, entry)),
    ]);
    inserted += part.length;
    options.afterBatch?.(cursor + part.length);
  }
  const revision = await db.prepare('SELECT revision FROM rental_meta').first<number>('revision');
  const result = await reconcile(db, bundle, now);
  check(result.verified, 'reconciliation');
  if (!state.sealed) {
    await db.batch([
      db
        .prepare('UPDATE rehearsal SET sealed=1 WHERE sealed=0 AND manifest=? AND cursor=?')
        .bind(bundle.checksum, entries.length),
      guard(),
      db.prepare('UPDATE rental_meta SET version=1 WHERE version=0 AND revision=?').bind(revision),
      guard(),
    ]);
  }
  return { ...result, inserted };
}

async function main() {
  const [mode, file, dir, name, ...extra] = process.argv.slice(2);
  check(file && !extra.length, 'usage');
  const bundle = readSnapshot(file);
  const { entries } = await preflight(bundle, new Date());
  if (mode === '--validate' && !dir && !name) {
    console.log(JSON.stringify({ valid: true, records: entries.length }));
    return;
  }
  check(mode === '--local' && dir && name, 'local target required');
  console.log(JSON.stringify(await withRehearsal(dir, name, true, (db) => importSnapshot(db, bundle))));
}
if (mainScript(import.meta.url)) main().catch(reportFailure);
