import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Miniflare, Response as Reply, type MiniflareOptions } from 'miniflare';
import { it, expect } from 'vitest';
import { input, target, release } from './production-fixture';
import { stageProduction } from '../live-migration';
import { digest } from '../rental-snapshot';
import { guardRelease } from '../production-release';
import type { D1Database } from '@cloudflare/workers-types';

const bot = 'payment-bot',
  generator = 'charge-generator',
  secret = 's'.repeat(40),
  key = 'k'.repeat(40);
const botId = '12345678-abcd-4123-8123-123456789abc',
  billingId = 'abcdef01-1234-4123-8123-123456789abc';
const root = 'https://example.invalid';
it('will not install over active, unknown, or mixed production versions', () => {
  const pair = [
    { name: bot, version: botId, closed: true, active: 0 },
    { name: generator, version: billingId, closed: true, active: 0 },
  ];
  expect(guardRelease(pair, [botId, billingId], 0)).toBe(true);
  for (const patch of [
    { closed: false },
    { active: 1 },
    { version: 'other' },
    { name: 'payment-bot-staging' },
  ])
    expect(() => guardRelease([{ ...pair[0]!, ...patch }, pair[1]!], [botId, billingId], 0)).toThrow();
  expect(() => guardRelease(pair, [botId, billingId], 1)).toThrow();
});
it('requires paired approval and a sealed production dataset, scopes callbacks and fails closed', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'fixed-production-'));
  let mf: Miniflare | undefined;
  try {
    const f = await input();
    const scripts = ['payment-worker', 'charge-generator'].map((dir) => {
      const dest = join(folder, dir);
      execFileSync(
        './node_modules/.bin/wrangler',
        ['deploy', 'src/production-d1.ts', '--env', '', '--dry-run', '--outdir', dest],
        { cwd: dir, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' }, stdio: 'pipe' },
      );
      return readFileSync(join(dest, 'production-d1.js'), 'utf8');
    });
    const replies: any[] = [];
    const common = {
      modules: true as const,
      compatibilityDate: '2024-12-30',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { PRODUCTION_DB: 'fictional' },
      outboundService: async (req: import('miniflare').Request) => {
        const host = new URL(req.url).hostname;
        if (host === 'api.telegram.org') {
          replies.push(await req.json());
          return Reply.json({ ok: true, result: { message_id: 7 } });
        }
        if (host === 'discord.invalid') return new Reply(null, { status: 204 });
        throw Error('Unexpected service');
      },
    };
    const bindings = {
      PRODUCTION_RELEASE: release,
      PRODUCTION_DATABASE: target.database,
      PRODUCTION_MANIFEST: digest(f.data),
      PRODUCTION_CONTROL: key,
      PRODUCTION_ACCOUNT: target.account,
      TELEGRAM_BOT_TOKEN: 'test',
      TELEGRAM_WEBHOOK_SECRET: secret,
      AUTHORIZED_USER_ID: '1234',
      DISCORD_WEBHOOK_URL: 'https://discord.invalid',
      RUN_TOKEN: 'r'.repeat(40),
    };
    const config = (other = release, version = billingId): MiniflareOptions => ({
      workers: [
        {
          ...common,
          name: bot,
          script: scripts[0]!,
          bindings: { ...bindings, APP_VERSION: { id: botId } },
          kvNamespaces: ['SESSION_KV'],
          serviceBindings: { PRODUCTION_GENERATOR: generator },
          durableObjects: {
            PRODUCTION_GATE: { className: 'ProductionGate', useSQLite: true },
            CONFIRM_LOCK: { className: 'ConfirmLock', useSQLite: true },
          },
        },
        {
          ...common,
          name: generator,
          script: scripts[1]!,
          bindings: { ...bindings, APP_VERSION: { id: version }, PRODUCTION_RELEASE: other },
          durableObjects: {
            PRODUCTION_GATE: { className: 'ProductionGate', scriptName: bot, useSQLite: true },
          },
        },
      ],
    });
    mf = new Miniflare(config());
    const control = async (body?: object, token = key) =>
      (await mf!.getWorker(bot)).fetch(root + '/__maintenance', {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token },
        body: body ? JSON.stringify(body) : undefined,
      });
    const send = async (id: number, cb?: string) => {
      const from = { id: 1234, first_name: 'Test', is_bot: false },
        message = {
          date: Math.floor(Date.now() / 1000) + 2,
          message_id: id,
          from,
          chat: { id: 1234, type: 'private' },
        };
      const event = cb
        ? { callback_query: { from, message, data: cb, id: String(id), chat_instance: 'demo' } }
        : {
            message: { ...message, text: '/pay', entities: [{ type: 'bot_command', offset: 0, length: 4 }] },
          };
      return (await mf!.getWorker(bot)).fetch(root, {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
        body: JSON.stringify({ update_id: id, ...event }),
      });
    };
    const open = {
      action: 'open',
      generation: 0,
      release,
      botVersion: botId,
      billingVersion: billingId,
      manifest: bindings.PRODUCTION_MANIFEST,
      database: target.database,
    };
    expect((await control(undefined, 'wrong')).status).toBe(401);
    expect((await send(1)).status).toBe(503);
    expect((await control(open)).ok).toBe(false);
    const db = (await mf.getD1Database('PRODUCTION_DB', bot)) as unknown as D1Database;
    await stageProduction(db, f);
    await mf.setOptions(config('b'.repeat(40)));
    expect((await control(open)).ok).toBe(false);
    await mf.setOptions(config());
    expect((await control({ ...open, botVersion: billingId })).ok).toBe(false);
    expect((await control({ ...open, action: 'select', backend: 'airtable' })).ok).toBe(false);
    expect((await control(open)).ok).toBe(true);
    expect((await send(2)).status).toBe(200);
    const button = replies.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
    expect(button).toMatch(/^g1:/);
    const count = replies.length;
    await send(2);
    expect(replies.length).toBe(count);
    await send(3, 'tenancy:recLease1');
    expect(replies.at(-1).text).toMatch(/expired/i);
    const run = async () =>
      (await mf!.getWorker(generator)).fetch(root + '/run', {
        headers: { Authorization: 'Bearer ' + bindings.RUN_TOKEN },
      });
    expect((await run()).ok).toBe(true);
    await mf.setOptions(config(release, botId));
    expect((await run()).status).toBe(503);
    await mf.setOptions(config());
    expect((await control({ action: 'close', generation: 1 })).ok).toBe(true);
    expect((await run()).status).toBe(503);
    expect((await control(open)).ok).toBe(false);
    expect((await control({ ...open, generation: 1 })).ok).toBe(true);
    await send(4, button);
    expect(replies.at(-1).text).toMatch(/expired/i);
  } finally {
    await mf?.dispose();
    rmSync(folder, { recursive: true, force: true });
  }
}, 60000);
