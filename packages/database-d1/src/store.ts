import type { RecoveryArchive } from './archive';
import type { VerifiedReads } from '@rent/database/selection';
import type { RentalStore } from '@rent/database';
import { calendarTime } from '@rent/tenancy';
import { connection } from './connection';
import { queries } from './queries';
import { writes } from './writes';

/** One instance per webhook update or generator invocation. Never retain the read revision across requests. */
function store(
  journal: boolean,
  db: D1Database,
  today: string,
  verified?: VerifiedReads,
  archive?: RecoveryArchive,
) {
  calendarTime(today);
  const session = connection(db, verified);
  return { ...queries(session, today), ...writes(session, today, journal, archive) } satisfies RentalStore;
}

export const createD1Store = store.bind(null, false);
export const rehearsalStore = store.bind(null, true);
export function productionStore(
  db: D1Database,
  today: string,
  verified: VerifiedReads | undefined,
  archive: RecoveryArchive,
) {
  if (!archive) throw Error('Missing recovery archive');
  return store(true, db, today, verified, archive);
}
