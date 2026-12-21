import { rentalMigrations, rentalSchemaVersion } from '../packages/database-d1/src/schema';
import type { D1Database } from '@cloudflare/workers-types';
import { readD1Migrations } from '@cloudflare/vitest-pool-workers/config';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, entities, type Entry } from './rental-snapshot';
import { preflight } from './rental-checks';
import { compareRows } from './reconcile-databases';
import { mainScript, readSnapshot, reportFailure, type Snapshot } from './export-rental-data';
import { installedSchema, targetState, withRehearsal } from './local-rehearsal';
export { localTarget } from './local-rehearsal';

const migrations = join(dirname(fileURLToPath(import.meta.url)), '../packages/database-d1/migrations');
async function initialize(db: D1Database, key: string) {
  const tables = (
    await db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
      )
      .all<{ name: string }>()
  ).results;
  if (!tables.length) {
    const files = await readD1Migrations(migrations);
    check(
      files.length === rentalSchemaVersion && files.every((file, i) => file.name === rentalMigrations[i]),
      'schema version',
    );
    await db.batch([
      ...files.flatMap((file) => file.queries.map((q) => db.prepare(q))),
      db.prepare('UPDATE rental_meta SET version=0'),
      db.prepare(
        'CREATE TABLE rehearsal(singleton INTEGER PRIMARY KEY CHECK(singleton=1), manifest TEXT NOT NULL, cursor INTEGER NOT NULL, sealed INTEGER NOT NULL, schema_version INTEGER NOT NULL, schema_json TEXT NOT NULL) STRICT',
      ),
      db.prepare(`INSERT INTO rehearsal VALUES(1,?,0,0,?,${installedSchema})`).bind(key, rentalSchemaVersion),
    ]);
  } else
    check(
      tables.some((t) => t.name === 'rehearsal'),
      'non-rehearsal destination',
    );
  const marker = await targetState(db);
  check(marker && marker.manifest === key, 'manifest');
  check(
    marker.intact === 1 &&
      !marker.extra &&
      marker.schema_version === rentalSchemaVersion &&
      ((marker.sealed === 0 && marker.version === 0) ||
        (marker.sealed === 1 && marker.version === rentalSchemaVersion)),
    'destination state',
  );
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
  const validated = await preflight(bundle, now);
  const { entries } = validated;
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
  const result = await compareRows(db, bundle, validated, state.sealed ? 'sealed' : 'loading');
  check(result.verified, 'reconciliation');
  if (!state.sealed) {
    await db.batch([
      db
        .prepare('UPDATE rehearsal SET sealed=1 WHERE sealed=0 AND manifest=? AND cursor=?')
        .bind(bundle.checksum, entries.length),
      guard(),
      db
        .prepare('UPDATE rental_meta SET version=? WHERE version=0 AND revision=?')
        .bind(rentalSchemaVersion, revision),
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
