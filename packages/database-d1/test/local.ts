import { applyD1Migrations, env, type D1Migration } from 'cloudflare:test';

const bindings = env as unknown as { LOCAL_RENT: D1Database; MIGRATIONS: D1Migration[] };
export const db = bindings.LOCAL_RENT;
export const migrations = bindings.MIGRATIONS;
export const migrate = () => applyD1Migrations(db, migrations);
export const today = '2026-12-09';
export const sql = (query: string, ...params: (string | number | null)[]) =>
  db.prepare(query).bind(...params);
