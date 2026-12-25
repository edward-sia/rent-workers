import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sealProduction } from '../../../packages/database-d1/test/local';
import { generator } from '../../src/production';
import { db, insert, migrate, snapshot, stored } from './d1-billing';

const release = 'f'.repeat(40);
const now = new Date(Date.UTC(2026, 11, 15));
const worker = generator('journal');
const events: string[] = [];
const command = vi.fn(async ({ action }: { action: string; token?: string }) => {
  events.push(action);
  return { backend: 'd1', generation: 1, token: command.mock.lastCall![0].token, release };
});
const config = {
  RUN_TOKEN: 'a'.repeat(32),
  DISCORD_WEBHOOK_URL: 'https://discord.test/webhook',
  PRODUCTION_GATE: { idFromName: () => 1, get: () => ({ command }) },
  PRODUCTION_RELEASE: release,
  PRODUCTION_IMPORT_RELEASE: release,
  PRODUCTION_BACKUP: 'd'.repeat(64),
  PRODUCTION_CONTROL: 'c'.repeat(40),
  PRODUCTION_ACCOUNT: 'e'.repeat(32),
  PRODUCTION_DATABASE: '12345678-1234-4123-8123-123456789abc',
  PRODUCTION_MANIFEST: 'b'.repeat(64),
  PRODUCTION_DB: db,
  APP_VERSION: { id: '22222222-2222-4222-8222-222222222222' },
} as unknown as Parameters<typeof worker.fetch>[1];

function run(settings: object = config, token = config.RUN_TOKEN) {
  const headers = { Authorization: 'Bearer ' + token };
  return worker.fetch(new Request('https://worker.test/run', { headers }), settings as typeof config);
}

beforeEach(async () => {
  events.length = 0;
  vi.useFakeTimers({ toFake: ['Date'], now });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    events.push(new URL(new Request(input, init).url).hostname);
    return new Response(null, { status: 204 });
  });
  await migrate();
  await insert('tenancies', { id: 'recT', label: 'Example', monthly_cents: 90000 });
  await sealProduction({
    account: config.PRODUCTION_ACCOUNT,
    database: config.PRODUCTION_DATABASE,
    release,
    manifest: config.PRODUCTION_MANIFEST,
    backup: config.PRODUCTION_BACKUP!,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('T01 T08 holds the billing ticket through delivery for manual and scheduled work', async () => {
  expect((await run(config, 'x'.repeat(32))).status).toBe(401);
  expect(events).toEqual([]);
  expect((await run()).status).toBe(200);
  expect(events).toEqual(['begin', 'writing', 'discord.test', 'finish']);
  expect(await stored('charges')).toHaveLength(1);
  events.length = 0;
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ scheduledTime: now }), config, ctx);
  await waitOnExecutionContext(ctx);
  expect(events).toEqual(['begin', 'discord.test', 'finish']);
  expect(await stored('charges')).toHaveLength(1);
});

it('T04 T05 T12 bills nothing when the gate or database is missing or unverified', async () => {
  const before = await snapshot();
  expect((await run({ ...config, PRODUCTION_GATE: undefined })).status).toBe(503);
  expect((await run({ ...config, PRODUCTION_DB: undefined })).status).toBe(503);
  expect(events).toEqual([]);
  expect((await run({ ...config, PRODUCTION_MANIFEST: '0'.repeat(64) })).status).toBe(503);
  expect(events).toEqual(['begin', 'finish']);
  expect(await snapshot()).toEqual(before);
});
