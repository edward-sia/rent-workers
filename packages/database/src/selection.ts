import type { RentalStore } from './store';
import type { SaveResult } from './types';

export type Backend = 'airtable' | 'd1';
export type Role = 'bot' | 'billing';
export type Notice = 'paused' | 'restart' | 'inspect';
export type Operation = 'payment' | 'move-in' | 'move-out' | 'property' | 'room' | 'rent change' | 'billing';
export type TrackStore = (store: RentalStore) => RentalStore;
export type Control = { generation: number; release: string } & (
  | { action: 'init' | 'pause' | 'resume' | 'complete' }
  | { action: 'select'; backend: string }
  | { action: 'reserve'; replace?: string }
  | { action: 'recover-airtable'; deployment: string; inspected: true }
);
export type Command = (
  | Control
  | { action: 'status' }
  | { action: 'enable-billing'; generation: number; release: string }
  | {
      action: 'begin';
      role: Role;
      release: string;
      update?: number;
      token?: string;
      reference?: string;
      notifyWhenPaused?: boolean;
    }
  | { action: 'writing'; token: string; operation: Operation }
  | { action: 'finish'; token: string; uncertain?: boolean; notice?: Notice }
  | { action: 'notified'; update: number }
  | {
      action: 'confirm-termination';
      generation: number;
      role: Role;
      token: string;
      reference: string;
      terminated: true;
      release: string;
    }
  | { action: 'resolve'; generation: number; token: string; inspected?: boolean }
) & { dataset?: string };
export type PendingClaim = {
  role: Role;
  operation: Operation | 'request';
  startedAt: number;
  token: string;
  uncertain: boolean;
};

export type RouteState = {
  backend: Backend;
  generation: number;
  paused: boolean;
  billingEnabled?: boolean;
  release: string;
  opened: number;
  deployment?: string;
  dataset?: string;
  history: {
    at: number;
    operator: string;
    action: Control['action'] | 'enable-billing' | 'resolve' | 'confirm-termination';
    from: Backend;
    to: Backend;
    generation: number;
    outcome: 'accepted';
  }[];
};

export type Status = RouteState & {
  pending: PendingClaim[];
  active: number;
  uncertain: number;
  duplicate?: boolean;
  notice?: Notice;
  token?: string;
};
export interface Staging {
  AIRTABLE_BASE_ID: string;
  RENT_SELECTOR: DurableObjectNamespace;
  RENT_DB: D1Database;
  RENT_CONTROL_TOKEN: string;
  RENT_RELEASE: string;
  RENT_MANIFEST: string;
  RENT_D1_ID: string;
  APP_VERSION: { id: string };
}

export const controlPath = '/__rental';
export function selector(env: Staging) {
  if (
    env.AIRTABLE_BASE_ID !== 'appzRYFa1yW5pQDEW' ||
    !env.RENT_DB ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(env.RENT_D1_ID) ||
    env.RENT_D1_ID === '00000000-0000-0000-0000-000000000000' ||
    !env.APP_VERSION?.id ||
    !/^[a-f0-9]{40}$/.test(env.RENT_RELEASE) ||
    !/^[a-f0-9]{64}$/.test(env.RENT_MANIFEST) ||
    !env.RENT_CONTROL_TOKEN ||
    env.RENT_CONTROL_TOKEN.length < 32
  )
    throw Error('Invalid staging configuration');
  const id = env.RENT_SELECTOR.idFromName('staging-rent');
  return {
    release: env.RENT_RELEASE,
    verify: (reads?: DatasetRead[]) => verifyDataset(env, reads),
    async command(input: Command) {
      const owner = env.RENT_SELECTOR.get(id) as unknown as {
        command(input: Command): Promise<Status | null>;
      };
      const result = await owner.command({ ...input, dataset: env.RENT_D1_ID + ':' + env.RENT_MANIFEST });
      if (!result) throw Error('Admission or control denied');
      return result;
    },
  };
}

export type DatasetRead = { sql: string; columns: string; argument?: string };
type ReadPlan = { queries: DatasetRead[]; onComplete?: (success: boolean) => void };
export type VerifiedReads = {
  revision: number;
  results: { sql: string; argument?: string; rows: unknown[] }[];
};

const verifiedRevision = `SELECT m.revision FROM rental_meta m CROSS JOIN rehearsal r
  WHERE m.singleton=1 AND r.singleton=1 AND m.version=2 AND r.schema_version=2
    AND r.sealed=1 AND r.manifest=?
    AND r.schema_json=(SELECT json_group_array(sql) FROM (SELECT sql FROM sqlite_schema
      WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name))`;

export async function verifyDataset(
  env: Pick<Staging, 'RENT_DB' | 'RENT_MANIFEST'>,
  reads: DatasetRead[] = [],
  production?: { account: string; database: string; release: string; backup?: string },
): Promise<VerifiedReads> {
  const parts = reads.map(({ sql, columns }, index) => {
    const fields = columns
      .split(' ')
      .map((c) => `'${c}',q.${c}`)
      .join(',');
    return `SELECT ${index},json_object(${fields}) FROM verified CROSS JOIN (${sql}) q`;
  });
  const scope = production
    ? ' AND EXISTS(SELECT 1 FROM production_identity WHERE account=? AND database_id=? AND release=?)'
    : '';
  const backup = production?.backup;
  const verifiedBackup = backup
    ? ' AND EXISTS(SELECT 1 FROM verified_backup b WHERE b.digest=? AND b.rows=r.cursor AND b.revision<=m.revision)'
    : '';
  const query = [
    `WITH verified AS MATERIALIZED (${verifiedRevision}${scope}${verifiedBackup})
      SELECT -1 AS part,revision AS payload FROM verified`,
    ...parts,
  ].join(' UNION ALL ');
  const args = reads.flatMap((r) => (r.argument === undefined ? [] : [r.argument]));
  const result = await env.RENT_DB.prepare(query)
    .bind(
      env.RENT_MANIFEST,
      ...(production ? [production.account, production.database, production.release] : []),
      ...(backup ? [backup] : []),
      ...args,
    )
    .all<{ part: number; payload: number | string }>();
  const [header, ...rows] = result.results;
  if (
    !result.success ||
    header?.part !== -1 ||
    typeof header.payload !== 'number' ||
    !Number.isSafeInteger(header.payload)
  )
    throw Error('Unverified dataset');
  const results = reads.map(({ sql, argument }) => ({ sql, argument, rows: [] as unknown[] }));
  for (const { part, payload } of rows) {
    const target = results[part];
    if (!target || typeof payload !== 'string') throw Error('Invalid dataset result');
    target.rows.push(JSON.parse(payload));
  }
  return { revision: header.payload, results };
}

function monitoredStore(
  store: RentalStore,
  write: <T extends SaveResult | SaveResult[]>(operation: Operation, save: () => Promise<T>) => Promise<T>,
): RentalStore {
  return {
    ...store,
    recordPayment: (input) => write('payment', () => store.recordPayment(input)),
    moveIn: (input) => write('move-in', () => store.moveIn(input)),
    moveOut: (input) => write('move-out', () => store.moveOut(input)),
    saveProperty: (input) => write('property', () => store.saveProperty(input)),
    saveRoom: (input) => write('room', () => store.saveRoom(input)),
    applyRentDecision: (input) => write('rent change', () => store.applyRentDecision(input)),
    generateRent: (input) => write('billing', () => store.generateRent(input)),
    generateRents:
      store.generateRents &&
      ((bills) => (bills.length ? write('billing', () => store.generateRents!(bills)) : Promise.resolve([]))),
  };
}

export type Admission = {
  command(input: Command): Promise<Status>;
  release: string;
  fixed?: Backend;
  verify(reads?: DatasetRead[]): Promise<VerifiedReads>;
};
export function admission<T>(env: Staging | Admission, ...args: AdmissionArgs<T>) {
  return withAdmission('command' in env ? env : selector(env), ...args);
}

type AdmissionArgs<T> = [
  role: Role,
  run: (ticket: Status, track: TrackStore, verified?: VerifiedReads) => Promise<T>,
  update?: number,
  notify?: (notice: Notice) => Promise<void>,
  reads?: (ticket: Status) => Promise<ReadPlan>,
];
export async function withAdmission<T>(
  owner: Admission,
  ...[role, run, update, notify, reads]: AdmissionArgs<T>
) {
  const requestId = crypto.randomUUID();
  const reference = crypto.randomUUID();
  console.info({ event: 'rental-invocation', role, reference });
  let ticket: Status;
  try {
    ticket = await owner.command({
      action: 'begin',
      role,
      release: owner.release,
      update,
      token: requestId,
      reference,
      notifyWhenPaused: !!notify,
    });
  } catch (error) {
    await owner.command({ action: 'finish', token: requestId, notice: 'restart' }).catch(() => undefined);
    throw error;
  }
  if (ticket.notice && notify && update !== undefined) {
    await notify(ticket.notice);
    await owner.command({ action: 'notified', update });
    return;
  }
  if (ticket.duplicate) return;
  const { token, backend } = ticket;
  if (
    !token ||
    !['airtable', 'd1'].includes(backend) ||
    !Number.isSafeInteger(ticket.generation) ||
    ticket.generation < 1 ||
    ticket.paused ||
    ticket.release !== owner.release ||
    (owner.fixed && (backend !== owner.fixed || token !== requestId))
  )
    throw Error('Invalid admission');

  let started = false;
  let uncertain = false;
  let notice: Notice | undefined;
  const track: TrackStore = (store) =>
    monitoredStore(store, async (operation, save) => {
      if (!started) await owner.command({ action: 'writing', token, operation });
      started = true;
      try {
        const result = await save();
        const outcomes: SaveResult[] = Array.isArray(result) ? result : [result];
        uncertain ||= outcomes.some(
          (item) => item.status === 'unknown' || (item.status === 'partial' && item.uncertain),
        );
        return result;
      } catch (error) {
        uncertain = true;
        throw error;
      }
    });
  try {
    let verified: VerifiedReads | undefined;
    if (backend === 'd1') {
      const plan = await reads?.(ticket);
      try {
        verified = await owner.verify(plan?.queries);
      } finally {
        plan?.onComplete?.(verified !== undefined);
      }
    }
    return await run(ticket, track, verified);
  } catch (error) {
    notice = started ? 'inspect' : 'restart';
    throw error;
  } finally {
    const finish = { action: 'finish', token, uncertain, notice } as const;
    await owner.command(finish).catch(() => owner.command(finish));
  }
}

export function authorised(request: Request, env: Pick<Staging, 'RENT_CONTROL_TOKEN'>) {
  const secret = env.RENT_CONTROL_TOKEN;
  const supplied = request.headers.get('Authorization') ?? '';
  if (!secret || secret.length < 32 || supplied.length !== secret.length + 7) return false;
  const expected = 'Bearer ' + secret;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return diff === 0;
}

export async function identity(env: Staging, backend: string) {
  const state = await selector(env).command({ action: 'status' });
  if (backend === 'd1') await verifyDataset(env);
  return {
    version: env.APP_VERSION.id,
    release: env.RENT_RELEASE,
    manifest: env.RENT_MANIFEST,
    database: env.RENT_D1_ID,
    selector: env.RENT_SELECTOR.idFromName('staging-rent').toString(),
    generation: state.generation,
    backend: state.backend,
    paused: state.paused,
  };
}

export const unavailable = () => new Response('Service unavailable', { status: 503 });
