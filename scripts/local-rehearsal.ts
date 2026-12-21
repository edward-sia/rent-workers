import { rentalSchemaVersion } from '../packages/database-d1/src/schema';
import type { D1Database } from '@cloudflare/workers-types';
import { Miniflare } from 'miniflare';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDirectory } from './export-rental-data';
import { check } from './rental-snapshot';

export function localTarget(name: string) {
  check(/^rehearsal-[a-z0-9][a-z0-9-]{0,47}$/.test(name), 'unsafe target');
  return name;
}

export async function withRehearsal<T>(
  directory: string,
  name: string,
  create: boolean,
  run: (db: D1Database) => Promise<T>,
) {
  const path = join(privateDirectory(directory), localTarget(name));
  const marker = join(path, '.rental-rehearsal');
  if (!existsSync(path)) {
    check(create, 'missing target');
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(marker, name, { flag: 'wx', mode: 0o600 });
  }
  privateDirectory(path);
  check(
    readdirSync(path, { recursive: true, withFileTypes: true }).every((entry) => !entry.isSymbolicLink()),
    'target link',
  );
  check(readFileSync(marker, 'utf8') === name, 'target identity');
  check(
    readdirSync(path).every((x) => x === '.rental-rehearsal' || x === 'storage'),
    'unexpected target',
  );
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null); } }',
    d1Databases: { REHEARSAL: name },
    d1Persist: join(path, 'storage'),
  });
  try {
    return await run((await mf.getD1Database('REHEARSAL')) as unknown as D1Database);
  } finally {
    await mf.dispose();
  }
}

export const installedSchema = `(SELECT json_group_array(sql) FROM
  (SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
    AND name NOT GLOB '_cf_*' ORDER BY type,name))`;

type TargetState = {
  manifest: string;
  cursor: number;
  sealed: number;
  schema_version: number;
  version: number;
  revision: number;
  intact: number;
  extra: number;
};

export async function targetState(db: D1Database) {
  return db
    .prepare(
      `SELECT manifest,cursor,sealed,schema_version,version,revision,
    schema_json=${installedSchema} AS intact,
    (SELECT count(*) FROM operations)+(SELECT count(*) FROM write_guard) AS extra
    FROM rehearsal CROSS JOIN rental_meta WHERE rehearsal.singleton=1 AND rental_meta.singleton=1`,
    )
    .first<TargetState>();
}

export function validTarget(state: TargetState, recovery = false) {
  const loading = state.sealed === 0 && state.version === 0;
  const ready = state.sealed === 1 && state.version === rentalSchemaVersion;
  return (
    state.intact === 1 &&
    state.schema_version === rentalSchemaVersion &&
    (loading || ready) &&
    (recovery || state.extra === 0)
  );
}
