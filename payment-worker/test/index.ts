import { webhookCallback } from 'grammy';
import { createBot } from '../src/bot';
import { requireWebhookSecret } from '../src/auth';
import { WEBHOOK_TIMEOUT_MS } from '../src/budget';
import type { Env } from '../src/types';

export { ConfirmLock } from '../src/confirm-lock';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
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

    const bot = createBot(env, startedAt);
    const handler = webhookCallback(bot, 'cloudflare-mod', { timeoutMilliseconds: WEBHOOK_TIMEOUT_MS });
    return handler(request);
  },
};
