import type { VerifiedReads } from '@rent/database/selection';
import type { RentalStore } from '@rent/database';
import { calendarTime } from '@rent/tenancy';
import { connection } from './connection';
import { queries } from './queries';
import { writes } from './writes';

/** One instance per webhook update or generator invocation. Never retain the read revision across requests. */
function store(journal: boolean, db: D1Database, today: string, verified?: VerifiedReads) {
  calendarTime(today);
  const session = connection(db, verified);
  return { ...queries(session, today), ...writes(session, today, journal) } satisfies RentalStore;
}

export const createD1Store = store.bind(null, false);
export const productionStore = store.bind(null, true);
