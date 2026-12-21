import { rentalSchemaVersion } from './schema';
import type { D1Database } from '@cloudflare/workers-types';

type Value = string | number | null;

export const unavailable = () => Error('Rental database unavailable');

/** A request pins the revision before its first read. A later write checks it inside the batch. */
export function connection(db: D1Database) {
  const prepare = (statement: string, ...args: Value[]) => db.prepare(statement).bind(...args);
  let pinned: Promise<number> | undefined;
  async function loadRevision() {
    try {
      const meta = await prepare('SELECT version,revision FROM rental_meta WHERE singleton=1').first<{
        version: number;
        revision: number;
      }>();
      if (meta?.version !== rentalSchemaVersion) throw unavailable();
      return meta.revision;
    } catch {
      throw unavailable();
    }
  }
  const revision = () => (pinned ??= loadRevision());
  async function all<T>(statement: string, ...args: Value[]) {
    await revision();
    try {
      return (await prepare(statement, ...args).all<T>()).results;
    } catch {
      throw unavailable();
    }
  }
  return { db, prepare, revision, all };
}

export type Connection = ReturnType<typeof connection>;
