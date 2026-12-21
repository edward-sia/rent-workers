import type { SaveResult } from './types';

export type Backend = 'airtable' | 'd1';
type Role = 'bot' | 'billing';
export type Command = {
  action: string;
  generation?: number;
  backend?: string;
  release?: string;
  role?: Role;
  update?: number;
  token?: string;
  uncertain?: boolean;
  dataset?: string;
  replace?: string;
  notifyWhenPaused?: boolean;
};
export type Status = {
  backend: Backend;
  generation: number;
  paused: boolean;
  release: string;
  opened: number;
  active: number;
  uncertain: number;
  duplicate?: boolean;
  declined?: boolean;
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
  const owner = env.RENT_SELECTOR.get(id) as unknown as { command(input: Command): Promise<Status | null> };
  return {
    async command(input: Command) {
      const result = await owner.command({ ...input, dataset: env.RENT_D1_ID + ':' + env.RENT_MANIFEST });
      if (!result) throw Error('Admission or control denied');
      return result;
    },
  };
}

export async function verifyDataset(env: Staging) {
  const row = await env.RENT_DB.prepare(
    `SELECT m.version,r.schema_version,r.sealed,r.manifest,
      r.schema_json=(SELECT json_group_array(sql) FROM (SELECT sql FROM sqlite_schema
        WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name)) AS intact
     FROM rental_meta m CROSS JOIN rehearsal r WHERE m.singleton=1 AND r.singleton=1`,
  ).first();
  if (
    !row ||
    row.version !== 2 ||
    row.schema_version !== 2 ||
    row.sealed !== 1 ||
    row.manifest !== env.RENT_MANIFEST ||
    row.intact !== 1
  )
    throw Error('Unverified dataset');
}

export async function admission<T>(
  env: Staging,
  role: Role,
  run: (ticket: Status, observe: (result: SaveResult) => void) => Promise<T>,
  update?: number,
  notifyPaused?: () => Promise<void>,
) {
  const owner = selector(env);
  const ticket = await owner.command({
    action: 'begin',
    role,
    release: env.RENT_RELEASE,
    update,
    notifyWhenPaused: !!notifyPaused,
  });
  if (ticket.declined && notifyPaused) {
    await notifyPaused();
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
    ticket.release !== env.RENT_RELEASE
  )
    throw Error('Invalid admission');
  let uncertain = false;
  let completed = false;
  try {
    if (backend === 'd1') await verifyDataset(env);
    const result = await run(ticket, (outcome) => {
      if (outcome.status === 'unknown' || (outcome.status === 'partial' && outcome.uncertain))
        uncertain = true;
    });
    completed = true;
    return result;
  } finally {
    await owner.command({ action: 'finish', token, uncertain: uncertain || !completed });
  }
}

export function authorised(request: Request, env: Staging) {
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
