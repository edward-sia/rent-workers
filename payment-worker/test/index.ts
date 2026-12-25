import { webhookCallback } from 'grammy';
import { createBot } from '../src/bot';
import { requireWebhookSecret } from '../src/auth';
import { WEBHOOK_TIMEOUT_MS } from '../src/budget';
import type { Env as BotEnv } from '../src/types';
import { comparison, type Env } from './airtable';

export { ConfirmLock } from '../src/confirm-lock';

export default {
  async fetch(request: Request, env: BotEnv): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
    if (url.pathname === '/__rental') return new Response(null, { status: 404 });
    if (
      'PRODUCTION_GATE' in env ||
      'PRODUCTION_DB' in env ||
      'RENT_SELECTOR' in env ||
      'RENT_DB' in env ||
      'RENT_MAINTENANCE' in env
    )
      return new Response(null, { status: 503 });
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({
        ok: true,
        service: 'payment-bot',
      });
    }

    if (request.method !== 'POST') {
      return new Response('payment-bot is running', { status: 200 });
    }

    const denied = requireWebhookSecret(request, env.TELEGRAM_WEBHOOK_SECRET);
    if (denied) return denied;

    const bot = createBot(env.rentalStore ? env : comparison(env as Env), startedAt);
    const handler = webhookCallback(bot, 'cloudflare-mod', { timeoutMilliseconds: WEBHOOK_TIMEOUT_MS });
    return handler(request);
  },
};
