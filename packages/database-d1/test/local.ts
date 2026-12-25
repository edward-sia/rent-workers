import { applyD1Migrations, env, type D1Migration } from 'cloudflare:test';

const bindings = env as unknown as { LOCAL_RENT: D1Database; MIGRATIONS: D1Migration[] };
export const db = bindings.LOCAL_RENT;
export const migrations = bindings.MIGRATIONS;
export const migrate = () => applyD1Migrations(db, migrations);
export const today = '2026-12-09';
export const sql = (query: string, ...params: (string | number | null)[]) =>
  db.prepare(query).bind(...params);

export async function seal(manifest: string) {
  await sql(
    'CREATE TABLE rehearsal(singleton INTEGER,manifest TEXT,cursor INTEGER,sealed INTEGER,schema_version INTEGER,schema_json TEXT)',
  ).run();
  await sql(
    `INSERT INTO rehearsal SELECT 1,?,0,1,2,json_group_array(sql) FROM
    (SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
      AND name NOT GLOB '_cf_*' ORDER BY type,name)`,
    manifest,
  ).run();
}

export async function sealProduction(production: {
  account: string;
  database: string;
  release: string;
  manifest: string;
  backup: string;
}) {
  await db.batch([
    sql('CREATE TABLE production_identity(account TEXT,database_id TEXT,release TEXT)'),
    sql('CREATE TABLE verified_backup(digest TEXT,rows INTEGER,revision INTEGER)'),
    sql('CREATE TABLE write_context(singleton INTEGER,operation TEXT)'),
    sql(
      'INSERT INTO production_identity VALUES(?,?,?)',
      production.account,
      production.database,
      production.release,
    ),
    sql('INSERT INTO verified_backup VALUES(?,0,0)', production.backup),
  ]);
  await seal(production.manifest);
}
