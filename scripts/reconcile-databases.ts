import type { D1Database } from '@cloudflare/workers-types';
import { calculate, preflight } from './rental-checks';
import { check, digest, entities, names, type DataRow, type Entry, type Name } from './rental-snapshot';
import { mainScript, readSnapshot, reportFailure, type Snapshot } from './export-rental-data';
import { withRehearsal } from './local-rehearsal';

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
    for (const entry of original)
      check(
        trial.some((e) => e.row.id === entry.row.id && e.name === entry.name),
        'missing original',
      );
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
  const totals = await calculate(next, source.day);
  const actual = await db
    .prepare('SELECT amount_cents-paid_cents AS balance FROM charges WHERE id=?')
    .bind(row.charge_id)
    .first('balance');
  check(actual === totals.derived.get(String(row.charge_id))?.Balance, 'recovery balance');
  return next;
}

export async function reconcile(db: D1Database, bundle: Snapshot, now = new Date()) {
  const { entries, expected } = await preflight(bundle, now);
  const differences: Record<string, number> = {};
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
    const result = await calculate(actual, bundle.day);
    for (const [id, fields] of expected.derived)
      if (!result.derived.has(id) || digest(result.derived.get(id)) !== digest(fields)) mismatch('derived');
    for (const key of ['reminders', 'summary', 'preview'] as const)
      if (digest(result[key]) !== digest(expected[key])) mismatch(key);
  } catch {
    mismatch('invalid derived state');
  }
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
