import { DurableObject } from 'cloudflare:workers';
import { portfolioTables } from '@rent/airtable-client';
import { archiveClient, journalStore, productionStore, type ArchiveConfig } from '@rent/database-d1';
import {
  maintenance,
  operator,
  production,
  type Production,
  type ProductionMode,
  type FixedRelease,
} from '@rent/database/production-admission';
import { unavailable, type Command } from '@rent/database/selection';
import { z } from 'zod';
import { guardedBot } from './guarded-bot';
import { coordinate } from './staging-selector';
import type { Env } from './types';

type Config = Env &
  Production &
  ArchiveConfig & { PRODUCTION_GENERATOR: Fetcher; PRODUCTION_WEBHOOK: string };
export class ProductionGate extends DurableObject {
  async command(input: Command, fixed: FixedRelease) {
    if (!fixed) return null;
    try {
      return coordinate(this.ctx.storage, input, fixed);
    } catch {
      return null;
    }
  }
}
const generation = z.number().int().nonnegative().safe(),
  token = z.string().uuid();
const controls = z.union([
  z.object({ action: z.literal('close'), generation }).strict(),
  z
    .object({
      action: z.enum(['open', 'enable-billing']),
      backup: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      generation,
      botVersion: token,
      billingVersion: token,
      release: z.string(),
      manifest: z.string(),
      database: z.string(),
    })
    .strict(),
  z.object({ action: z.literal('resolve'), generation, token, inspected: z.literal(true) }).strict(),
  z
    .object({
      action: z.literal('confirm-termination'),
      generation,
      token,
      role: z.enum(['bot', 'billing']),
      reference: token,
      terminated: z.literal(true),
    })
    .strict(),
]);
async function pendingUpdates(env: Config) {
  const webhook = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/getWebhookInfo', {
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  if (
    !webhook.ok ||
    !env.PRODUCTION_WEBHOOK ||
    !env.CONFIRM_LOCK ||
    !env.SESSION_KV ||
    !env.AUTHORIZED_USER_ID ||
    !env.TELEGRAM_WEBHOOK_SECRET ||
    !env.TELEGRAM_BOT_USERNAME
  )
    throw Error('Missing bot settings');
  const info = z
    .object({
      ok: z.literal(true),
      result: z.object({ url: z.string().url(), pending_update_count: z.number().int().nonnegative() }),
    })
    .parse(await webhook.json());
  if (new URL(info.result.url).href !== env.PRODUCTION_WEBHOOK) throw Error('Unknown webhook');
  return info.result.pending_update_count;
}

async function journalSummary(owner: ReturnType<typeof production>) {
  const tables = ['properties', 'tenants', 'rooms', 'tenancies', 'charges', 'payments', 'rent_changes'];
  const counts = tables.map((t) => '(SELECT count(*) FROM ' + t + ') AS ' + t);
  const { revision, results } = await owner.verify([
    {
      sql: `SELECT ${counts.join(',')},
    (SELECT COALESCE(sum(amount_cents),0) FROM charges) AS billed,
    (SELECT COALESCE(sum(amount_cents),0) FROM payments) AS paid,
    (SELECT count(*) FROM recovery_changes) AS journal`,
      columns: [...tables, 'billed', 'paid', 'journal'].join(' '),
    },
  ]);
  const totals = results[0]!.rows[0] as Record<string, number>;
  return { revision, totals: { ...totals, records: tables.reduce((n, t) => n + totals[t]!, 0) } };
}
async function control(request: Request, env: Config, owner: ReturnType<typeof production>) {
  if (!operator(request, env)) return new Response(null, { status: 401 });
  const headers = { 'Cache-Control': 'no-store' };
  const { identity, command, release } = owner;
  const state = await command({ action: 'status' });
  if (request.method === 'GET') {
    const check = owner.journal && new URL(request.url).searchParams.has('verify');
    const summary = check ? await journalSummary(owner) : undefined;
    const queue = check ? await pendingUpdates(env) : undefined;
    return Response.json({ ...state, identity, ...summary, queue }, { headers });
  }
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const parsed = controls.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const input = parsed.data;
  if (input.generation !== state.generation) return new Response(null, { status: 409 });
  if (!('botVersion' in input)) {
    const operation =
      input.action === 'close'
        ? { action: 'pause' as const, generation: input.generation, release }
        : { ...input, release };
    return Response.json(await command(operation), { headers });
  }
  const billing = input.action === 'enable-billing';
  if (
    (billing ? !owner.journal || state.paused || state.billingEnabled : !state.paused) ||
    identity.backup !== input.backup ||
    state.active ||
    identity.version !== input.botVersion ||
    input.billingVersion === input.botVersion ||
    identity.manifest !== input.manifest ||
    identity.database !== input.database ||
    input.release !== release
  )
    throw Error('Unapproved pair');
  if (owner.fixed === 'airtable' && !portfolioTables(env)) throw Error('Missing portfolio tables');
  if ((await pendingUpdates(env)) !== 0) throw Error('Pending updates');
  let archive: string | null = null;
  let revision: number | undefined;
  if (owner.fixed === 'd1') {
    const verified = await owner.verify();
    if (owner.journal) revision = verified.revision;
    else archive = await archiveClient(env).check(env.PRODUCTION_DB!);
  }
  const response = await env.PRODUCTION_GENERATOR.fetch('https://billing.internal' + maintenance, {
    headers: { Authorization: 'Bearer ' + env.PRODUCTION_CONTROL },
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Error('Billing unavailable');
  const peer = await response.json<Record<string, unknown>>();
  const expected = {
    ...identity,
    archive,
    version: input.billingVersion,
    generation: state.generation,
    paused: !billing,
    ...(owner.journal ? { revision } : {}),
  };
  if (Object.entries(expected).some(([field, value]) => peer[field] !== value))
    throw Error('Mismatched peer');
  const status = await command(
    { action: billing ? 'enable-billing' : 'resume', generation: state.generation, release },
    { bot: identity.version, billing: input.billingVersion },
  );
  return Response.json(status, { headers });
}

export function paymentWorker(backend: ProductionMode) {
  return {
    async fetch(request: Request, env: Config) {
      const started = Date.now();
      const path = new URL(request.url).pathname;
      if (path === '/__rental') return new Response(null, { status: 404 });
      try {
        const owner = production(env, backend);
        if (path === maintenance) return await control(request, env, owner);
        if (path === '/health' && request.method === 'GET')
          return Response.json({ ok: true, service: 'payment-bot' });
        return await guardedBot(
          request,
          { ...env, RENT_DB: env.PRODUCTION_DB },
          started,
          owner,
          owner.journal
            ? journalStore
            : (db, day, verified) => productionStore(db, day, verified, archiveClient(env)),
        );
      } catch {
        return unavailable();
      }
    },
  };
}
