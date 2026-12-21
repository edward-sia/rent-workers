import { rentalSchemaVersion } from '../packages/database-d1/src/schema';
import { queries } from '../packages/database-d1/src/queries';
import { previewGeneration } from '@rent/database';
import { occupancy } from '@rent/tenancy';
import {
  bucketOutstandingCharges,
  groupReminderChargesByTenant,
  type ReminderCharge,
} from '../payment-worker/src/outstanding';
import type { D1Database } from '@cloudflare/workers-types';
import { calculate, preflight } from './rental-checks';
import { check, digest, entities, names, type DataRow, type Entry, type Name } from './rental-snapshot';
import { mainScript, readSnapshot, reportFailure, type Snapshot } from './export-rental-data';
import { targetState, withRehearsal } from './local-rehearsal';

export type TrialID = { table: Name; source: string; target: string };
export function matchTrialIds(entries: Entry[], pairs: TrialID[], original: Entry[]) {
  // Only explicitly paired records created by the same trial step may differ in ID.
  const baseline = new Set(original.map((x) => x.row.id));
  const targets = new Map<string, string>();
  const sources = new Set<string>();
  for (const pair of pairs) {
    check(
      !baseline.has(pair.source) &&
        !baseline.has(pair.target) &&
        !sources.has(pair.source) &&
        !targets.has(pair.target),
      'mapping',
    );
    check(
      entries.some((e) => e.name === pair.table && e.row.id === pair.target),
      'mapping',
    );
    targets.set(pair.target, pair.source);
    sources.add(pair.source);
  }
  return entries.map(({ name, row }) => {
    const mapped: DataRow = { ...row, id: targets.get(row.id) ?? row.id };
    for (const [column, kind] of Object.values(entities[name].fields)) {
      if (names.includes(kind as Name) && typeof mapped[column] === 'string')
        mapped[column] = targets.get(String(mapped[column])) ?? mapped[column]!;
    }
    return { name, row: mapped };
  });
}

/** Match trial records by an externally recorded creation step. Only new system-generated times vary. */
export function compareTrials(original: Entry[], left: Entry[], right: Entry[], pairs: TrialID[]) {
  const mapped = matchTrialIds(right, pairs, original);
  const baseline = new Set(original.map((e) => e.row.id));
  for (const trial of [left, right]) {
    check(new Set(trial.map((e) => e.row.id)).size === trial.length, 'mapping');
    check(trial.filter((e) => !baseline.has(e.row.id)).length === pairs.length, 'mapping');
    for (const entry of original) {
      check(
        trial.find((e) => e.row.id === entry.row.id)?.row.created_at === entry.row.created_at,
        'historical timestamp',
      );
      check(
        trial.some((e) => e.row.id === entry.row.id && e.name === entry.name),
        'missing original',
      );
    }
  }
  for (const pair of pairs)
    check(
      left.some((e) => e.name === pair.table && e.row.id === pair.source),
      'mapping',
    );
  const canonical = (entries: Entry[]) => {
    const ordered = entries
      .filter((e) => e.name === 'Rent Changes')
      .sort((a, b) => String(a.row.created_at).localeCompare(String(b.row.created_at)));
    return entries
      .map(({ name, row }) => {
        if (baseline.has(row.id)) return { name, row };
        const created_at =
          name === 'Rent Changes' ? String(ordered.findIndex((e) => e.row.id === row.id)) : 'generated';
        return { name, row: { ...row, created_at } };
      })
      .sort((a, b) => a.row.id.localeCompare(b.row.id));
  };
  return { verified: digest(canonical(left)) === digest(canonical(mapped)), paired: pairs.length };
}

/** Rehearse a single authorised recovery into a disposable in-memory copy. Never write to either source. */
export async function recoverReceipt(
  db: D1Database,
  source: Snapshot,
  copy: Entry[],
  id: string,
  now = new Date(),
) {
  const { entries } = await preflight(source, now);
  check(!entries.some((x) => x.row.id === id), 'existing receipt');
  const row = await db
    .prepare(
      'SELECT id,created_at,charge_id,label,amount_cents,paid_date,method,notes FROM payments WHERE id=?',
    )
    .bind(id)
    .first<DataRow>();
  check(row && entries.some((x) => x.name === 'Charges' && x.row.id === row.charge_id), 'recovery link');
  const stable = copy.filter((x) => x.row.id !== id);
  check(digest(stable) === digest(entries), 'changed original');
  const recovered: Entry = { name: 'Payments', row };
  const previous = copy.filter((x) => x.row.id === id);
  check(
    previous.length === 0 || (previous.length === 1 && digest(previous[0]) === digest(recovered)),
    'conflicting receipt',
  );
  const next = [...stable, recovered];
  const expected = await calculate(next, source.day, source.capturedAt);
  const result = await compareRows(db, source, { entries: next, expected }, 'recovery');
  check(result.verified, 'recovery mismatch');
  return next;
}

export async function reconcile(db: D1Database, bundle: Snapshot, now = new Date()) {
  return compareRows(db, bundle, await preflight(bundle, now), 'sealed');
}

export async function compareRows(
  db: D1Database,
  bundle: Snapshot,
  { entries, expected }: Awaited<ReturnType<typeof preflight>>,
  mode: 'sealed' | 'loading' | 'recovery',
) {
  const before = await targetState(db);
  const completed = mode === 'loading' ? 0 : 1;
  const differences: Record<string, number> = {};
  if (
    !before ||
    !before.intact ||
    (mode !== 'recovery' && before.extra) ||
    before.schema_version !== rentalSchemaVersion ||
    before.version !== (completed ? rentalSchemaVersion : 0) ||
    before.sealed !== completed ||
    before.manifest !== bundle.checksum ||
    before.cursor !== entries.length - (mode === 'recovery' ? 1 : 0)
  )
    differences.destination = 1;
  function mismatch(category: string) {
    differences[category] = (differences[category] ?? 0) + 1;
  }
  const actual: Entry[] = [];
  const wanted = new Map(entries.map((e) => [e.row.id, e]));
  for (const name of names) {
    const model = entities[name];
    const columns = ['id', 'created_at', ...Object.values(model.fields).map(([col]) => col)];
    const query =
      'SELECT ' +
      columns.join(',') +
      (name === 'Charges' ? ',paid_cents' : '') +
      ' FROM ' +
      model.table +
      ' ORDER BY id';
    const rows = (await db.prepare(query).all<DataRow>()).results;
    for (const row of rows) {
      const source = wanted.get(row.id);
      if (!source || source.name !== name) {
        mismatch('extra');
        continue;
      }
      wanted.delete(row.id);
      if (name === 'Charges') {
        if (row.paid_cents !== expected.derived.get(row.id)!['Amount Paid']) mismatch('paid total');
        delete row.paid_cents;
      }
      for (const key of columns) if (row[key] !== source.row[key]) mismatch(name + '.' + key);
      actual.push({ name, row });
    }
  }
  if (wanted.size) differences.missing = wanted.size;
  if ((await db.prepare('PRAGMA foreign_key_check').all()).results.length) mismatch('foreign keys');
  try {
    // Recompute relational sums and the reminder window independently with SQL.
    const leaseTotals = await db
      .prepare(
        `SELECT t.id,coalesce(sum(c.amount_cents),0) AS billed,
      coalesce(sum(c.paid_cents),0) AS paid FROM tenancies t LEFT JOIN charges c
      ON c.tenancy_id=t.id GROUP BY t.id`,
      )
      .all<{ id: string; billed: number; paid: number }>();
    for (const lease of leaseTotals.results) {
      const f = expected.derived.get(lease.id);
      if (
        !f ||
        f['Total Billed'] !== lease.billed ||
        f['Total Paid'] !== lease.paid ||
        f.Balance !== lease.billed - lease.paid
      )
        mismatch('lease totals');
    }
    const reminder = await db
      .prepare(
        `SELECT id,tenancy_id AS lease,due_date AS due,
        amount_cents-paid_cents AS cents, CASE WHEN due_date<? THEN 'now' ELSE 'soon' END AS section
        FROM charges WHERE amount_cents>paid_cents AND due_date<=date(?,'+14 days') ORDER BY due_date,id`,
      )
      .bind(bundle.day, bundle.day)
      .all();
    if (digest(reminder.results) !== digest(expected.reminders)) mismatch('reminder query');
    // Read-only projections also work during quarantine. The Worker store stays disabled.
    const store = queries(
      {
        all: async <T>(statement: string, ...args: (number | string | null)[]) =>
          (
            await db
              .prepare(statement)
              .bind(...args)
              .all<T>()
          ).results,
      },
      bundle.day,
    );
    const plan = await previewGeneration(store, new Date(bundle.capturedAt));
    if (digest(plan) !== digest(expected.preview)) mismatch('billing projection');
    const rows = await store.readRooms();
    const phases = rows.rooms.map((r) => {
      const active = rows.agreements.some(
        (t) =>
          t.fields.Room?.includes(r.id) &&
          occupancy(t.fields['Start Date']!, t.fields['End Date'], bundle.day) === 'occupied',
      );
      const status = r.fields.Status;
      return {
        id: r.id,
        status: status === 'Maintenance' || status === 'Archived' ? status : active ? 'Occupied' : 'Vacant',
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
    for (const [id, fields] of expected.derived)
      if (!result.derived.has(id) || digest(result.derived.get(id)) !== digest(fields)) mismatch('derived');
    for (const key of ['reminders', 'summary', 'preview'] as const)
      if (digest(result[key]) !== digest(expected[key])) mismatch(key);
  } catch {
    mismatch('invalid derived state');
  }
  if (digest(before) !== digest(await targetState(db))) mismatch('concurrent modification');
  return { verified: Object.keys(differences).length === 0, records: actual.length, differences };
}

async function main() {
  const [file, dir, name, ...extra] = process.argv.slice(2);
  check(file && dir && name && !extra.length, 'usage');
  const snapshot = readSnapshot(file);
  await preflight(snapshot, new Date());
  const result = await withRehearsal(dir, name, false, (db) => reconcile(db, snapshot));
  console.log(JSON.stringify(result));
  if (!result.verified) process.exitCode = 1;
}
if (mainScript(import.meta.url)) main().catch(reportFailure);
