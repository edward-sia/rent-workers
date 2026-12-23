import { verify, type KeyObject } from 'node:crypto';
import { readD1Migrations } from '@cloudflare/vitest-pool-workers/config';
import type { D1Database } from '@cloudflare/workers-types';
import { fileURLToPath, URL } from 'node:url';
import {
  check,
  columnNames,
  digest,
  entities,
  names,
  normalize,
  recordSchema,
  type Records,
  type Name,
  type Entry,
} from './rental-snapshot';
import { stagingBase } from './export-rental-data';
import { calculate } from './rental-checks';
import { loadValidated } from './import-d1';
import { rentalSchemaVersion } from '../packages/database-d1/src/schema';

type Identity = { source: string; account: string; database: string; name: string; release: string };
type Run = Identity & {
  runId: string;
  capturedAt: string;
  day: string;
  manifest: string;
  requestLimit: number;
  schema: number;
};
export type FrozenData = {
  source: string;
  capturedAt: string;
  entries: Entry[];
  inventory: Record<string, string[]>;
  exceptions: string[];
};
export type Migration = {
  destination: Pick<Identity, 'name' | 'account' | 'database'> & { bindings: number };
  target: Identity & { publicKey: KeyObject };
  data: FrozenData;
  approval: { run: Run; signature: string };
  now: Date;
};

export function limitedReads<A extends unknown[], T extends { status: number }>(
  limit: number,
  send: (...args: A) => Promise<T>,
) {
  check(Number.isSafeInteger(limit) && limit >= 0, 'budget');
  let stopped = false;
  return async (...args: A) => {
    check(!stopped && limit > 0, 'read budget exhausted');
    limit--;
    try {
      const result = await send(...args);
      check(result.status === 200, 'read rejected');
      return result;
    } catch (error) {
      stopped = true;
      throw error;
    }
  };
}
const dayOf = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Australia/Melbourne',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format;
function validate({ data, target, destination, approval: { run, signature }, now }: Migration) {
  const { publicKey, ...identity } = target;
  check(
    destination.bindings === 0 &&
      destination.name === target.name &&
      destination.database === target.database &&
      destination.account === target.account,
    'destination',
  );
  check(
    publicKey.type === 'public' &&
      publicKey.asymmetricKeyType === 'ed25519' &&
      verify(null, Buffer.from(digest(run)), publicKey, Buffer.from(signature, 'base64')),
    'approval',
  );
  check(
    /^app[a-zA-Z0-9]+$/.test(data.source) && data.source !== stagingBase && data.source === target.source,
    'source',
  );
  check(
    /^[a-f0-9]{32}$/.test(target.account) &&
      /^rent-production-[a-z0-9-]+$/.test(target.name) &&
      /^[a-f0-9]{40}$/.test(target.release) &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(target.database) &&
      !/^0+$/.test(target.database.replaceAll('-', '')),
    'destination',
  );
  check(
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(run.runId) &&
      Number.isSafeInteger(run.requestLimit) &&
      run.requestLimit >= 0 &&
      digest(run) ===
        digest({
          ...identity,
          runId: run.runId,
          capturedAt: data.capturedAt,
          day: dayOf(now),
          manifest: digest(data),
          schema: rentalSchemaVersion,
          requestLimit: run.requestLimit,
        }),
    'identity',
  );
  const captured = Date.parse(data.capturedAt);
  check(
    now.getTime() >= captured && now.getTime() - captured <= 86400000 && dayOf(captured) === dayOf(now),
    'stale',
  );
  const ids = new Set(data.entries.map((e) => e.row.id));
  check(ids.size > 0 && ids.size === data.entries.length, 'duplicate');
  const historical = new Set(data.exceptions);
  const allowed = new Set(historical);
  const records = {} as Records;
  check(historical.size === data.exceptions.length, 'duplicate exception');
  for (const n of names) {
    const rows = data.entries.filter((e) => e.name === n);
    check(digest(rows.map((e) => e.row.id)) === digest([...data.inventory[n]!].sort()), 'inventory');
    records[n] = rows.map(({ row }) => {
      check(
        /^rec[\w-]+$/.test(row.id) &&
          Number.isFinite(Date.parse(row.created_at)) &&
          digest(Object.keys(row).sort()) === digest(columnNames(n).sort()),
        'columns',
      );
      const fields: Record<string, unknown> = {};
      for (const [key, [column, kind]] of Object.entries(entities[n].fields)) {
        const value = row[column];
        if (value !== null)
          fields[key] =
            kind === 'cents' ? Number(value) / 100 : names.includes(kind as Name) ? [value] : value;
      }
      if (row.monthly_cents === null)
        check(
          allowed.delete(row.id) &&
            row.end_date &&
            row.end_date < dayOf(now) &&
            !data.entries.some((e) => e.name === 'Charges' && e.row.tenancy_id === row.id),
          'legacy rent',
        );
      if (row.amount_cents === 0)
        check(
          allowed.delete(row.id) &&
            (n === 'Charges'
              ? row.kind === 'Rent' && row.due_date && row.due_date < dayOf(now)
              : n === 'Payments' &&
                data.entries.some(
                  (e) => e.name === 'Charges' && e.row.id === row.charge_id && e.row.amount_cents === 0,
                )),
          'legacy zero',
        );
      return recordSchema.parse({ id: row.id, createdTime: row.created_at, fields });
    });
  }
  check(digest(normalize(records, dayOf(now), historical)) === digest(data.entries), 'invalid rows');
  check(
    !allowed.size &&
      digest(data.entries.map((e) => e.row.id)) ===
        digest(names.flatMap((n) => [...data.inventory[n]!].sort())),
    'inventory order',
  );
  return { checksum: run.manifest, day: dayOf(now), capturedAt: data.capturedAt };
}

function journalTriggers() {
  return names.flatMap((name) => {
    const table = entities[name].table;
    const cols = columnNames(name);
    const row = (side: string) => 'json_object(' + cols.map((c) => `'${c}',${side}.${c}`).join(',') + ')';
    return ['INSERT', 'UPDATE']
      .map((event) => {
        const update = event === 'UPDATE';
        const when = update ? 'UPDATE OF ' + cols.join(',') : event;
        return `CREATE TRIGGER log_${table}_${event} AFTER ${when} ON ${table} WHEN (SELECT sealed FROM rehearsal)=1 BEGIN
   INSERT INTO recovery_changes(operation,entity,record_id,prior,current)
   VALUES(COALESCE((SELECT operation FROM write_context WHERE singleton=1),RAISE(ABORT,'missing write context')),
          '${table}',NEW.id,${update ? row('OLD') : 'NULL'},${row('NEW')}); END`;
      })
      .concat(
        `CREATE TRIGGER retain_${table} BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'retain history'); END`,
      );
  });
}
export async function stageProduction(
  db: D1Database,
  input: Migration,
  afterBatch?: (cursor: number) => void,
) {
  input = structuredClone(input);
  const bundle = validate(input);
  const { entries } = input.data;
  const expected = await calculate(entries, bundle.day, bundle.capturedAt);
  check(!expected.preview.pending.some((x) => 'conflict' in x), 'billing conflict');
  const run = input.approval.run;
  const files = await readD1Migrations(
    fileURLToPath(new URL('../packages/database-d1/production', import.meta.url)),
  );
  check(files.map((f) => f.name).join(',') === '0001_recovery.sql,0002_verified_backup.sql', 'migration');
  const setup = files.flatMap((f) => f.queries).map((sql) => db.prepare(sql));
  const approval = digest(run);
  setup.push(
    db
      .prepare('INSERT INTO production_identity VALUES(1,?,?,?,?,?)')
      .bind(run.account, run.database, run.source, run.release, approval),
  );
  setup.push(...journalTriggers().map((sql) => db.prepare(sql)));
  const result = await loadValidated(
    db,
    { bundle, entries, expected },
    { batchSize: 25, afterBatch },
    {
      schema: (sql) => sql.map((q) => q.replace('amount_cents BETWEEN 1 AND', 'amount_cents BETWEEN 0 AND')),
      additional: setup,
      beforeSeal: db.prepare(
        'INSERT INTO write_guard SELECT 0 WHERE EXISTS(SELECT 1 FROM write_context) OR EXISTS(SELECT 1 FROM recovery_changes)',
      ),
      async verify(db, cursor) {
        const row = await db
          .prepare(
            'SELECT approval FROM production_identity WHERE NOT EXISTS(SELECT 1 FROM write_context) AND NOT EXISTS(SELECT 1 FROM recovery_changes)',
          )
          .first('approval');
        check(row === approval, 'run changed');
        const prefix = entries.slice(0, cursor);
        for (const n of names) {
          const actual = await db
            .prepare(`SELECT ${columnNames(n).join(',')} FROM ${entities[n].table} ORDER BY id`)
            .all();
          check(
            digest(actual.results) === digest(prefix.filter((e) => e.name === n).map((e) => e.row)),
            'changed prefix',
          );
        }
      },
    },
  );
  const revision = await db.prepare('SELECT revision FROM rental_meta').first<number>('revision');
  const counts = Object.fromEntries(names.map((n) => [n, input.data.inventory[n]!.length]));
  return { ...result, manifest: bundle.checksum, baseline: digest(entries), counts, revision };
}
