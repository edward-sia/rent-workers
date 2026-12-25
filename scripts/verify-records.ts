import { queries } from '../packages/database-d1/src/queries';
import { previewGeneration } from '@rent/database';
import { occupancy } from '@rent/tenancy';
import {
  bucketOutstandingCharges,
  groupReminderChargesByTenant,
  type ReminderCharge,
} from '../payment-worker/src/outstanding';
import type { D1Database } from '@cloudflare/workers-types';
import { rentalSchemaVersion } from '../packages/database-d1/src/schema';
import { calculate, type CheckedRecords } from './rental-checks';
import { check, columnNames, digest, entities, names } from './rental-records';
import type { DataRow, Entry, Name, Value } from './rental-records';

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

export type TrialID = { table: Name; source: string; target: string };
const byId = (entries: Entry[]) => new Map(entries.map((e) => [e.row.id, e]));

export function matchTrialIds(entries: Entry[], pairs: TrialID[], original: Entry[]) {
  const baseline = new Set(original.map((x) => x.row.id));
  const records = byId(entries);
  check(records.size === entries.length, 'mapping');
  const targets = new Map<string, string>();
  const sources = new Set<string>();
  for (const pair of pairs) {
    check(!baseline.has(pair.source) && !baseline.has(pair.target), 'mapping');
    check(!sources.has(pair.source) && !targets.has(pair.target), 'mapping');
    check(records.get(pair.target)?.name === pair.table, 'mapping');
    targets.set(pair.target, pair.source);
    sources.add(pair.source);
  }
  return entries.map(({ name, row }) => {
    const mapped: DataRow = { ...row, id: targets.get(row.id) ?? row.id };
    for (const [column, kind] of Object.values(entities[name].fields)) {
      const link = row[column];
      if (names.includes(kind as Name) && typeof link === 'string') mapped[column] = targets.get(link) ?? link;
    }
    return { name, row: mapped };
  });
}

export function compareTrials(original: Entry[], left: Entry[], right: Entry[], pairs: TrialID[]) {
  const mapped = matchTrialIds(right, pairs, original);
  const baseline = new Set(original.map((e) => e.row.id));
  const sources = byId(left);
  check(sources.size === left.length, 'mapping');
  for (const pair of pairs) check(sources.get(pair.source)?.name === pair.table, 'mapping');
  for (const trial of [sources, byId(right)]) {
    check(trial.size === baseline.size + pairs.length, 'mapping');
    for (const { name, row } of original) {
      const existing = trial.get(row.id);
      check(existing?.name === name, 'missing original');
      check(existing.row.created_at === row.created_at, 'historical timestamp');
    }
  }
  const canonical = (entries: Entry[]) => {
    const changeOrder = new Map(
      entries
        .filter((e) => e.name === 'Rent Changes')
        .sort((a, b) => a.row.created_at.localeCompare(b.row.created_at))
        .map(({ row }, i) => [row.id, String(i)]),
    );
    return entries
      .map(({ name, row }) => {
        if (baseline.has(row.id)) return { name, row };
        const created_at = changeOrder.get(row.id) ?? 'generated';
        return { name, row: { ...row, created_at } };
      })
      .sort((a, b) => a.row.id.localeCompare(b.row.id));
  };
  return { verified: digest(canonical(left)) === digest(canonical(mapped)), paired: pairs.length };
}

export async function compareRows(
  db: D1Database,
  { bundle, entries, expected }: CheckedRecords,
  mode: 'sealed' | 'loading',
) {
  async function all<T>(sql: string, ...args: Value[]) {
    const { results } = await db.prepare(sql).bind(...args).all<T>();
    return results;
  }
  const before = await targetState(db);
  const completed = mode === 'loading' ? 0 : 1;
  const differences: Record<string, number> = {};
  if (
    !before ||
    !validTarget(before) ||
    before.sealed !== completed ||
    before.manifest !== bundle.checksum ||
    before.cursor !== entries.length
  )
    differences.destination = 1;
  function mismatch(category: string) {
    differences[category] = (differences[category] ?? 0) + 1;
  }
  const actual: Entry[] = [];
  const wanted = byId(entries);
  for (const name of names) {
    const columns = columnNames(name);
    const paid = name === 'Charges' ? ',paid_cents' : '';
    const query = `SELECT ${columns.join(',')}${paid} FROM ${entities[name].table} ORDER BY id`;
    for (const row of await all<DataRow>(query)) {
      const source = wanted.get(row.id);
      if (!source || source.name !== name) {
        mismatch('extra');
        continue;
      }
      wanted.delete(row.id);
      if (name === 'Charges') {
        if (row.paid_cents !== expected.paid.get(row.id)) mismatch('paid total');
        delete row.paid_cents;
      }
      for (const key of columns) if (row[key] !== source.row[key]) mismatch(name + '.' + key);
      actual.push({ name, row });
    }
  }
  if (wanted.size) differences.missing = wanted.size;
  if ((await all('PRAGMA foreign_key_check')).length) mismatch('foreign keys');
  try {
    const leaseTotals = await all<{ id: string; billed: number; paid: number }>(
      `SELECT t.id,coalesce(sum(c.amount_cents),0) AS billed,
      coalesce(sum(c.paid_cents),0) AS paid FROM tenancies t LEFT JOIN charges c
      ON c.tenancy_id=t.id GROUP BY t.id`,
    );
    for (const lease of leaseTotals) {
      const total = expected.leases.get(lease.id);
      if (total?.billed !== lease.billed || total.paid !== lease.paid) mismatch('lease totals');
    }
    const reminders = await all(
      `SELECT id,tenancy_id AS lease,due_date AS due,
        amount_cents-paid_cents AS cents, CASE WHEN due_date<? THEN 'now' ELSE 'soon' END AS section
        FROM charges WHERE amount_cents>paid_cents AND due_date<=date(?,'+14 days') ORDER BY due_date,id`,
      bundle.day,
      bundle.day,
    );
    if (digest(reminders) !== digest(expected.reminders)) mismatch('reminder query');
    const store = queries({ all }, bundle.day);
    const plan = await previewGeneration(store, new Date(bundle.capturedAt));
    if (digest(plan) !== digest(expected.preview)) mismatch('billing projection');
    const { rooms, agreements } = await store.readRooms();
    const occupied = new Set(
      agreements
        .filter(
          ({ fields }) => occupancy(fields['Start Date']!, fields['End Date'], bundle.day) === 'occupied',
        )
        .flatMap(({ fields }) => fields.Room ?? []),
    );
    const phases = rooms.map((r) => {
      const status = r.fields.Status;
      return {
        id: r.id,
        status:
          status === 'Maintenance' || status === 'Archived'
            ? status
            : occupied.has(r.id)
              ? 'Occupied'
              : 'Vacant',
      };
    });
    if (digest(phases) !== digest(expected.occupancy)) mismatch('occupancy');
    const buckets = bucketOutstandingCharges({
      today: bundle.day,
      horizonDays: 14,
      tenancies: await store.reminderLabels(),
      charges: await store.listOutstanding({ purpose: 'reminder', today: bundle.day }),
    });
    const groups = (bills: ReminderCharge[]) =>
      groupReminderChargesByTenant(bills).map((g) => ({
        id: g.tenancyId,
        label: g.tenantLabel,
        subtotal: Math.round(g.subtotal * 100),
        first: g.charges[0]!.dueDate,
        ids: g.charges.map((b) => b.chargeId),
      }));
    if (digest({ now: groups(buckets.payNow), soon: groups(buckets.dueSoon) }) !== digest(expected.groups))
      mismatch('reminder order');
    const result = await calculate(actual, bundle.day, bundle.capturedAt);
    for (const key of ['reminders', 'summary', 'preview'] as const)
      if (digest(result[key]) !== digest(expected[key])) mismatch(key);
  } catch {
    mismatch('invalid derived state');
  }
  if (digest(before) !== digest(await targetState(db))) mismatch('concurrent modification');
  return { verified: Object.keys(differences).length === 0, records: actual.length, differences };
}
