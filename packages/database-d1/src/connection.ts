import type { VerifiedReads } from '@rent/database/selection';
import { rentalSchemaVersion } from './schema';
import type { D1Database } from '@cloudflare/workers-types';

type Value = string | number | null;

export const unavailable = () => Error('Rental database unavailable');

/** A request pins the revision before its first read. A later write checks it inside the batch. */
export function connection(db: D1Database, verified?: VerifiedReads) {
  const prepare = (statement: string, ...args: Value[]) => db.prepare(statement).bind(...args);
  const pending = verified?.results ?? [];
  let pinned = verified?.results.length ? Promise.resolve(verified.revision) : undefined;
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
    const index = pending.findIndex(
      (r) =>
        r.sql === statement &&
        (r.argument === undefined ? !args.length : args.length === 1 && r.argument === args[0]),
    );
    if (index >= 0) return pending.splice(index, 1)[0]!.rows as T[];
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
