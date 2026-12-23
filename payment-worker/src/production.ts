import { DurableObject } from 'cloudflare:workers';
import { portfolioTables } from '@rent/airtable-client';
import { archiveClient, productionStore, type ArchiveConfig } from '@rent/database-d1';
import {
  maintenance,
  operator,
  production,
  type Production,
  type FixedRelease,
} from '@rent/database/production-admission';
import { unavailable, type Backend, type Command } from '@rent/database/selection';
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
      action: z.literal('open'),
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
async function control(request: Request, env: Config, owner: ReturnType<typeof production>) {
  if (!operator(request, env)) return new Response(null, { status: 401 });
  const headers = { 'Cache-Control': 'no-store' };
  const { identity, command, release } = owner;
  const state = await command({ action: 'status' });
  if (request.method === 'GET') return Response.json({ ...state, identity }, { headers });
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const parsed = controls.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const input = parsed.data;
  if (input.generation !== state.generation) return new Response(null, { status: 409 });
  if (input.action !== 'open') {
    const operation =
      input.action === 'close'
        ? { action: 'pause' as const, generation: input.generation, release }
        : { ...input, release };
    return Response.json(await command(operation), { headers });
  }
  if (
    !state.paused ||
    state.active ||
    identity.version !== input.botVersion ||
    input.billingVersion === input.botVersion ||
    identity.manifest !== input.manifest ||
    identity.database !== input.database ||
    input.release !== release
  )
    throw Error('Unapproved pair');
  if (owner.fixed === 'airtable' && !portfolioTables(env)) throw Error('Missing portfolio tables');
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
      result: z.object({ url: z.string().url(), pending_update_count: z.literal(0) }),
    })
    .parse(await webhook.json());
  if (new URL(info.result.url).href !== env.PRODUCTION_WEBHOOK) throw Error('Unknown webhook');
  let archive: string | null = null;
  if (owner.fixed === 'd1') {
    await owner.verify();
    archive = await archiveClient(env).check(env.PRODUCTION_DB!);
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
    paused: true,
  };
  if (Object.entries(expected).some(([field, value]) => peer[field] !== value))
    throw Error('Mismatched peer');
  const status = await command(
    { action: 'resume', generation: state.generation, release },
    { bot: identity.version, billing: input.billingVersion },
  );
  return Response.json(status, { headers });
}

export function paymentWorker(backend: Backend) {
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
          (db, day, verified) => productionStore(db, day, verified, archiveClient(env)),
        );
      } catch {
        return unavailable();
      }
    },
  };
}
