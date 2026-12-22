import type { VerifiedReads } from '@rent/database/selection';
import type { RentalStore } from '@rent/database';
import { calendarTime } from '@rent/tenancy';
import { connection } from './connection';
import { queries } from './queries';
import { writes } from './writes';

/** One instance per webhook update or generator invocation. Never retain the read revision across requests. */
export function createD1Store(db: D1Database, today: string, verified?: VerifiedReads) {
  calendarTime(today);
  const session = connection(db, verified);
  return { ...queries(session, today), ...writes(session, today) } satisfies RentalStore;
}
