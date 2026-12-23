import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDirectory } from './export-rental-data';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { D1Database } from '@cloudflare/workers-types';
import {
  check,
  columnNames,
  digest,
  entities,
  names,
  type DataRow,
  type Entry,
  type Name,
} from './rental-snapshot';
import { targetState, validTarget } from './local-rehearsal';
import { compareTrials, type TrialID } from './reconcile-databases';

type Change = {
  sequence: number;
  operation: string;
  table: string;
  record_id: string;
  prior: DataRow | null;
  current: DataRow;
};
export type Recovery = { manifest: string; rows: Entry[]; changes: Change[] };
type Mapping = { sequence: number; operation: string; source: string; destination: string; verified: string };

export async function readRecovery(db: D1Database): Promise<Recovery> {
  const state = await targetState(db);
  check(state && state.sealed === 1 && validTarget(state, true), 'invalid source');
  const rows: Entry[] = [];
  for (const name of names) {
    const { table } = entities[name];
    const scan = await db
      .prepare('SELECT ' + columnNames(name).join(',') + ' FROM ' + table + ' ORDER BY id')
      .all<DataRow>();
    rows.push(...scan.results.map((row) => ({ name, row })));
  }
  check(!(await db.prepare('PRAGMA foreign_key_check').all()).results.length, 'links');
  check(!(await db.prepare('SELECT count(*) n FROM write_context').first('n')), 'unfinished operation');
  const events = await db.prepare('SELECT * FROM recovery_changes ORDER BY sequence').all<{
    sequence: number;
    operation: string;
    entity: string;
    record_id: string;
    prior: string | null;
    current: string;
  }>();
  const changes = events.results.map(({ sequence, operation, entity, record_id, prior, current }) => ({
    sequence,
    operation,
    table: entity,
    record_id,
    prior: prior === null ? null : JSON.parse(prior),
    current: JSON.parse(current),
  }));
  check(digest(state) === digest(await targetState(db)), 'concurrent modification');
  return { manifest: state.manifest, rows, changes };
}

const canonical = (rows: Entry[]) =>
  digest([...rows].sort((a, b) => (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0)));
function mapped(row: DataRow, name: Name, ids: Map<string, string>) {
  const copy: DataRow = { ...row, id: ids.get(row.id) ?? row.id };
  for (const [column, kind] of Object.values(entities[name].fields)) {
    const value = row[column];
    if (names.includes(kind as Name) && typeof value === 'string') copy[column] = ids.get(value) ?? value;
  }
  return copy;
}
function replay(
  start: Entry[],
  changes: Change[],
  mappings: Mapping[],
  destinations: Pick<Mapping, 'destination'>[] = mappings,
) {
  const rows = new Map(start.map((e) => [e.row.id, e]));
  check(rows.size === start.length, 'duplicate');
  const ids = new Map<string, string>(),
    ledger: Mapping[] = [],
    pairs: TrialID[] = [];
  for (const [i, c] of changes.entries()) {
    const name = names.find((n) => entities[n].table === c.table);
    check(name && c.sequence === i + 1 && c.operation && c.current.id === c.record_id, 'change identity');
    const prior = rows.get(ids.get(c.record_id) ?? c.record_id);
    if (c.prior) {
      check(prior?.name === name && digest(prior.row) === digest(mapped(c.prior, name, ids)), 'prior row');
    } else {
      check(!prior, 'duplicate create');
      const destination = destinations[i]?.destination ?? c.record_id;
      check(/^rec[\w-]+$/.test(destination) && !rows.has(destination), 'destination collision');
      ids.set(c.record_id, destination);
      pairs.push({ table: name, source: c.record_id, target: destination });
    }
    const row = mapped(c.current, name, ids);
    for (const [column, kind] of Object.values(entities[name].fields)) {
      const value = row[column];
      if (names.includes(kind as Name) && value !== null)
        check(typeof value === 'string' && rows.get(value)?.name === kind, 'missing parent');
    }
    rows.set(row.id, { name, row });
    const proof = {
      sequence: c.sequence,
      operation: c.operation,
      source: c.record_id,
      destination: row.id,
      verified: digest(row),
    };
    if (i < mappings.length) check(digest(mappings[i]) === digest(proof), 'ledger mismatch');
    ledger.push(proof);
  }
  return { rows: [...rows.values()], ledger, pairs };
}
export function reconstruct(baseline: Recovery, changes: Change[]) {
  const { rows } = replay(baseline.rows, changes, []);
  return {
    manifest: baseline.manifest,
    changes,
    rows: rows.sort(
      (a, b) =>
        names.indexOf(a.name) - names.indexOf(b.name) ||
        (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0),
    ),
  };
}
export function planRecovery(baseline: Entry[], current: Entry[], snapshot: Recovery, manifest: string) {
  check(manifest === snapshot.manifest && /^[a-f0-9]{64}$/.test(manifest), 'manifest');
  check(canonical(baseline) === canonical(current), 'source drift');
  const replayed = replay(baseline, snapshot.changes, []);
  check(canonical(replayed.rows) === canonical(snapshot.rows), 'incomplete changes');
  const body = { baseline, ...snapshot };
  return { ...body, approval: digest(body) };
}

export function applyRecovery(
  plan: ReturnType<typeof planRecovery>,
  approved: string,
  current: Entry[],
  ledger: Mapping[],
  limit = Infinity,
  created: Map<string, string> = new Map(),
) {
  const { approval, ...body } = plan;
  check(approval === approved && digest(body) === approval, 'changed plan');
  check(
    ledger.length <= plan.changes.length &&
      (limit === Infinity || (Number.isSafeInteger(limit) && limit >= 0)),
    'progress',
  );
  const old = replay(plan.baseline, plan.changes.slice(0, ledger.length), ledger);
  check(canonical(old.rows) === canonical(current), 'destination drift');
  const changes = plan.changes.slice(0, ledger.length + limit);
  const mappings = changes.map((change, i) => {
    if (ledger[i] || change.prior) return ledger[i] ?? { destination: change.record_id };
    const destination = created.get(change.record_id);
    check(destination, 'missing destination');
    return { destination };
  });
  const next = replay(plan.baseline, changes, ledger, mappings);
  if (changes.length === plan.changes.length)
    check(compareTrials(plan.baseline, plan.rows, next.rows, next.pairs).verified, 'recovery mismatch');
  return { ...next, applied: changes.length - ledger.length };
}

export function checkpoint(data: unknown, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}
export function restoreCheckpoint<T = Recovery>(text: string, key: Buffer): T {
  const bytes = Buffer.from(text, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
}

export function saveCheckpoint(
  directory: string,
  snapshot: Recovery | { snapshot: Recovery; progress: ReturnType<typeof applyRecovery> },
  key: Buffer,
) {
  const file = join(privateDirectory(directory), digest(snapshot) + '.enc');
  writeFileSync(file, checkpoint(snapshot, key), { mode: 0o600, flag: 'wx', flush: true });
  return file;
}
