import { webhookCallback } from 'grammy';
import { createD1Store } from '@rent/database-d1';
import { db } from '../../../packages/database-d1/test/local';
import { createBot } from '../../src/bot';
import { WEBHOOK_TIMEOUT_MS } from '../../src/budget';
import { melbourneDateISO } from '../../src/format';
import type { Env } from '../../src/types';
import { SECRET, USER_ID, testEnv } from './helpers';

export { db, migrate, seal, sql } from '../../../packages/database-d1/test/local';
export * from '../../../packages/database-d1/test/rental';

const SESSION_KEY = `session:${USER_ID}`;

export function telegramUpdate(body: object, overrides: Partial<Env> = {}): Promise<Response> {
  const bot = createBot(
    { ...testEnv, rentalStore: () => createD1Store(db, melbourneDateISO()), ...overrides },
    Date.now(),
  );
  const request = new Request('https://worker.test/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify(body),
  });
  return webhookCallback(bot, 'cloudflare-mod', { timeoutMilliseconds: WEBHOOK_TIMEOUT_MS })(request);
}

export async function seedSession(session: object): Promise<void> {
  await testEnv.SESSION_KV.put(SESSION_KEY, JSON.stringify(session), { expirationTtl: 3600 });
}

export async function readSession(): Promise<any> {
  return testEnv.SESSION_KV.get(SESSION_KEY, 'json');
}

export function texts(payloads: any[]): string[] {
  return payloads.filter((payload) => payload.text !== undefined).map((payload) => String(payload.text));
}

export function lastReply(payloads: any[]): any {
  return payloads.filter((payload) => payload.text !== undefined).at(-1);
}
