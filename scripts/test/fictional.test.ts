import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { D1Database } from '@cloudflare/workers-types';
import { Miniflare, Response as Reply } from 'miniflare';
import { expect, it } from 'vitest';
import { fixtureConfig } from '../deploy-fictional';
import { capture, stagingBase } from '../export-rental-data';
import { importSnapshot } from '../import-d1';
import { source, stamp } from './rental-fixtures';

const manifest = '30e8949d48d29bcf9f99ff3e3e5b5fea16a0f505a627cf5808cd472fb9ee2432';
const read = (path: string) => readFileSync(path, 'utf8');

it('only deploys fictional staging from main and keeps billing manual', () => {
  const billing = JSON.parse(read('charge-generator/wrangler.jsonc')).env.fictional;
  expect(billing?.name).toBe('charge-generator-staging');
  expect(billing.triggers.crons).toEqual([]);
  expect(billing.d1_databases[0].database_name).toBe('rent-ab-trial');
  const bot = read('payment-worker/wrangler.toml').split('[env.fictional]')[1]!;
  expect(bot).toContain('TELEGRAM_BOT_USERNAME = "ChwqueudciBot"');
  expect(bot).toContain(billing.d1_databases[0].database_id);
  expect(bot + JSON.stringify(billing)).not.toMatch(/AIRTABLE|PRODUCTION_/);
  expect(read('.github/workflows/deploy-staging.yml')).not.toMatch(/activate|RENT_CONTROL_TOKEN/);
  expect(JSON.parse(read('package.json')).scripts['deploy:staging']).toBe('tsx scripts/deploy-fictional.ts');
});

it('both staging bundles reject a different dataset and serve only verified D1, without provider secrets', async () => {
  const out = mkdtempSync(join(tmpdir(), 'fixture-'));
  const owner = 'payment-bot-staging';
  const peer = 'charge-generator-staging';
  let mf: Miniflare | undefined;
  try {
    const requests: string[] = [];
    const worker = (cwd: string, name: string) => {
      execFileSync(
        './node_modules/.bin/wrangler',
        ['deploy', '--dry-run', '--env', 'fictional', '--outdir', out],
        { cwd, stdio: 'pipe' },
      );
      return {
        name,
        modules: true,
        script: read(join(out, 'fictional.js')),
        compatibilityDate: '2026-04-26',
        compatibilityFlags: ['nodejs_compat'],
        d1Databases: { RENT_DB: 'shared-test' },
        bindings: {
          APP_VERSION: { id: 'test' },
          AUTHORIZED_USER_ID: '1234',
          TELEGRAM_BOT_USERNAME: 'ChwqueudciBot',
          TELEGRAM_WEBHOOK_SECRET: 't'.repeat(32),
          TELEGRAM_BOT_TOKEN: 'test',
          RUN_TOKEN: 'r'.repeat(32),
          DISCORD_WEBHOOK_URL: 'https://discord.test',
        },
        outboundService: async (req: import('miniflare').Request) => {
          requests.push(new URL(req.url).hostname);
          return Reply.json({ ok: true, result: { message_id: 7 } });
        },
      };
    };
    const gate = { className: 'FictionalGate', useSQLite: true };
    mf = new Miniflare({
      workers: [
        {
          ...worker('payment-worker', owner),
          kvNamespaces: ['SESSION_KV'],
          durableObjects: {
            CONFIRM_LOCK: { className: 'ConfirmLock', useSQLite: true },
            RENT_SELECTOR: gate,
          },
        },
        {
          ...worker('charge-generator', peer),
          durableObjects: { RENT_SELECTOR: { ...gate, scriptName: owner } },
        },
      ],
    });
    const db = (await mf.getD1Database('RENT_DB', owner)) as unknown as D1Database;
    await importSnapshot(db, await capture(stagingBase, source().read, stamp), { now: stamp });
    const bot = await mf.getWorker(owner),
      billing = await mf.getWorker(peer);
    const health = 'https://fixture.test/health';
    for (const app of [bot, billing]) expect((await app.fetch(health)).status).toBe(503);
    await db.prepare('UPDATE rehearsal SET manifest=?').bind(manifest).run();
    for (const app of [bot, billing]) {
      expect(await (await app.fetch(health)).json()).toMatchObject({
        ok: true,
        backend: 'd1',
        fictional: true,
      });
      expect((await app.fetch('https://fixture.test/__rental')).status).toBe(404);
    }
    const run = 'https://fixture.test/run';
    expect((await billing.fetch(run, { method: 'POST' })).status).toBe(401);
    expect(requests).toEqual([]);
    const post = () =>
      bot.fetch('https://fixture.test/', {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 't'.repeat(32) },
        body: JSON.stringify({
          update_id: 1,
          message: {
            message_id: 1,
            chat: { id: 1234, type: 'private' },
            from: { id: 1234 },
            date: Math.floor(Date.now() / 1000) + 10,
            text: '/pay',
            entities: [{ type: 'bot_command', offset: 0, length: 4 }],
          },
        }),
      });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect(requests).toEqual(['api.telegram.org']);
    expect(
      (await billing.fetch(run, { method: 'POST', headers: { Authorization: 'Bearer ' + 'r'.repeat(32) } }))
        .status,
    ).toBe(200);
    expect(requests).toEqual(['api.telegram.org', 'discord.test']);
  } finally {
    await mf?.dispose();
    rmSync(out, { recursive: true, force: true });
  }
}, 30000);

it('rejects unrelated database IDs before publishing either Worker', () => {
  for (const file of ['payment-worker/wrangler.toml', 'charge-generator/wrangler.jsonc']) {
    expect(() => fixtureConfig(read(file), '12345678-1234-4123-8123-123456789abc')).toThrow();
  }
});
