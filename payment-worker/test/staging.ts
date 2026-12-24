import { verifyAirtableAccess } from '@rent/database-airtable';
import {
  authorised,
  controlPath,
  identity,
  selector,
  unavailable,
  type Staging,
} from '@rent/database/selection';
import { z } from 'zod';
import { guardedBot } from '../src/guarded-bot';
import {comparison,type Env} from './airtable';
export { ConfirmLock } from '../src/confirm-lock';
export { StagingSelector } from './staging-selector';

type Config = Env & Staging & { RENT_BOT_URL: string; RENT_GENERATOR?: Fetcher };
const generation = z.number().int().nonnegative().safe();
const controls = z.union([
  z
    .object({
      action: z.literal('recover-airtable'),
      generation,
      deployment: z.string().regex(/^[a-f0-9]{40}$/),
      inspected: z.literal(true),
    })
    .strict(),
  z.object({ action: z.enum(['init', 'pause', 'resume', 'complete']), generation }).strict(),
  z
    .object({
      action: z.literal('reserve'),
      generation,
      release: z.string().regex(/^[a-f0-9]{40}$/),
      replace: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .optional(),
    })
    .strict(),
  z.object({ action: z.literal('select'), generation, backend: z.enum(['airtable', 'd1']) }).strict(),
  z
    .object({
      action: z.literal('confirm-termination'),
      generation,
      role: z.enum(['bot', 'billing']),
      token: z.string().uuid(),
      reference: z.string().uuid(),
      terminated: z.literal(true),
    })
    .strict(),
  z
    .object({
      action: z.literal('resolve'),
      generation,
      token: z.string().uuid(),
      inspected: z.literal(true),
    })
    .strict(),
]);

async function verifyPair(env: Config, target: string) {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getWebhookInfo`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !env.RENT_GENERATOR) throw Error('Verification unavailable');
  const info = z
    .object({
      ok: z.literal(true),
      result: z.object({ url: z.string(), pending_update_count: z.literal(0) }),
    })
    .parse(await response.json());
  if (new URL(info.result.url).href !== new URL(env.RENT_BOT_URL).href) throw Error('Unexpected webhook');
  const peer = await env.RENT_GENERATOR.fetch(
    'https://generator.internal' + controlPath + '?check=' + target,
    {
      headers: { Authorization: 'Bearer ' + env.RENT_CONTROL_TOKEN },
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!peer.ok) throw Error('Generator unavailable');
  const local = await identity(env, target);
  const expected = z.object({
    version: z.string().min(1),
    checked: z.literal(target),
    release: z.literal(local.release),
    manifest: z.literal(local.manifest),
    database: z.literal(local.database),
    selector: z.literal(local.selector),
    generation: z.literal(local.generation),
    backend: z.literal(local.backend),
    paused: z.literal(true),
  });
  expected.parse(await peer.json());
  if (!local.paused) throw Error('Not paused');
  if (target === 'recover-airtable') await verifyAirtableAccess(env, 'PAYMENTS');
}

async function control(request: Request, env: Config) {
  if (!authorised(request, env) || env.RENT_CONTROL_TOKEN === env.TELEGRAM_WEBHOOK_SECRET)
    return new Response(null, { status: 401 });
  const owner = selector(env);
  const current = await owner.command({ action: 'status' });
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method === 'GET')
    return Response.json({ ...current, identity: await identity(env, 'airtable') }, { headers });
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const parsed = controls.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const command = parsed.data;
  if (command.generation !== current.generation) return new Response(null, { status: 409 });
  if (command.action === 'recover-airtable') {
    if (
      !current.paused ||
      current.active ||
      current.backend !== 'd1' ||
      current.deployment !== command.deployment ||
      command.deployment !== env.RENT_RELEASE
    )
      return new Response(null, { status: 409 });
    await verifyPair(env, command.action);
  } else if (command.action === 'select' || command.action === 'resume' || command.action === 'complete') {
    if (current.active || !current.paused) return new Response(null, { status: 409 });
    await verifyPair(env, command.action === 'select' ? command.backend : current.backend);
  }
  return Response.json(
    await owner.command(command.action === 'resolve' ? command : { release: env.RENT_RELEASE, ...command }),
    { headers },
  );
}

export default {
  async fetch(request: Request, env: Config) {
    const started = Date.now();
    const path = new URL(request.url).pathname;
    if (path === '/health') return Response.json({ ok: true, service: 'payment-bot' });
    try {
      if (path === controlPath) return await control(request, env);

      return await guardedBot(request, comparison(env), started, selector(env));
    } catch {
      return unavailable();
    }
  },
};
