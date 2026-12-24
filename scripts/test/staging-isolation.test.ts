import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { D1Database } from '@cloudflare/workers-types';
import { Miniflare, Response as Reply, type MiniflareOptions } from 'miniflare';
import { capture, stagingBase } from '../export-rental-data';
import { importSnapshot } from '../import-d1';
import { source, stamp } from './rental-fixtures';
import { tableIds } from '../../packages/database/test/records';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
it('keeps the addressed bot username in the fictional environment only', () => {
  const [local, staging] = read('payment-worker/wrangler.toml').split('[env.fictional]');
  expect(local).not.toContain('TELEGRAM_BOT_USERNAME');
  expect(staging).toContain('TELEGRAM_BOT_USERNAME = "ChwqueudciBot"');
});
it('T12 M07 configures a staging-only shared gate, D1 and ordered SQLite migrations', () => {
  const bot = read('payment-worker/wrangler.toml');
  const generator = JSON.parse(read('charge-generator/wrangler.jsonc'));
  expect(generator.d1_databases).toBeUndefined();
  expect(generator.durable_objects).toBeUndefined();
  expect(generator.env.fictional.durable_objects.bindings).toContainEqual({
    name: 'RENT_SELECTOR',
    class_name: 'FictionalGate',
    script_name: 'payment-bot-staging',
  });
  expect(bot).toMatch(
    /env\.fictional\.migrations[\s\S]*ConfirmLock[\s\S]*env\.fictional\.migrations[\s\S]*FictionalGate/,
  );
});
it('M07 preserves pending updates on push and manual dispatch', () => {
  const workflow = read('.github/workflows/deploy-staging.yml');
  expect(workflow).toContain('workflow_dispatch');
  expect(workflow).toContain('cancel-in-progress: false');
  expect(read('scripts/deploy-fictional.ts')).not.toMatch(/drop_pending_updates|setWebhook/);
});

function bundle(path: string, folder: string, environment: string) {
  const out = join(folder, path, environment || 'production');
  execFileSync(
    './node_modules/.bin/wrangler',
    ['deploy', 'test/' + environment + '.ts', '--dry-run', '--outdir', out, '--env', ''],
    {
      cwd: path,
      env: {
        ...process.env,
        CI: 'true',
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_LOG_PATH: join(folder, 'build.log'),
      },
    },
  );
  return read(join(out, environment + '.js'));
}

it('T01–T03 T06 T09 T10 M07 M09 switches two built Workers, drains the queue and preserves independent writes', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'rental-pair-'));
  const owner = 'payment-bot-staging',
    consumer = 'charge-generator-staging';
  const botUrl = 'https://' + owner + '.demo.workers.dev';
  const secret = 'z'.repeat(42),
    token = 'a'.repeat(35),
    release = 'f'.repeat(40);
  const api = source();
  const snapshot = await capture(stagingBase, api.read, stamp);
  let pending = 0,
    airReads = 0,
    airWrites = 0;
  const replies: { text: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }[] = [];
  let mf: Miniflare | undefined;
  try {
    const scripts = ['payment-worker', 'charge-generator'].map((path) => {
      expect(bundle(path, folder, 'index')).not.toContain('staging-rent');
      return bundle(path, folder, 'staging');
    });
    let denyProbe = false;
    let probes = 0;
    const common = {
      modules: true,
      compatibilityDate: '2026-04-26',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { RENT_DB: 'shared-test' },
      bindings: {
        AIRTABLE_BASE_ID: stagingBase,
        AIRTABLE_TOKEN: 'test',
        RENT_D1_ID: '12345678-1234-4123-8123-123456789abc',
        RENT_MANIFEST: snapshot.checksum,
        RENT_CONTROL_TOKEN: secret,
        RENT_RELEASE: release,
        RENT_BOT_URL: botUrl,
        AUTHORIZED_USER_ID: '1234',
        TELEGRAM_BOT_TOKEN: 'test',
        TELEGRAM_WEBHOOK_SECRET: token,
        RUN_TOKEN: token,
        DISCORD_WEBHOOK_URL: 'https://discord.test',
        APP_VERSION: { id: 'local' },
      },
      outboundService: async (request: import('miniflare').Request) => {
        const url = new URL(request.url);
        if (url.hostname === 'api.telegram.org') {
          if (url.pathname.endsWith('getWebhookInfo'))
            return Reply.json({ ok: true, result: { url: botUrl, pending_update_count: pending } });
          const body = (await request.json()) as (typeof replies)[number];
          replies.push(body);
          return Reply.json({ ok: true, result: { message_id: 7 } });
        }
        if (url.hostname === 'discord.test') return new Reply(null, { status: 204 });
        if (url.hostname === 'api.airtable.com') {
          const name = Object.entries(tableIds).find(
            ([, id]) => url.pathname.split('/')[3] === id,
          )?.[0] as keyof typeof api.rows;
          if (request.method === 'GET') {
            airReads++;
            if (url.searchParams.get('filterByFormula') === 'FALSE()') {
              probes++;
              return denyProbe ? new Reply(null, { status: 403 }) : Reply.json({ records: [] });
            }
            const forJanuary = url.searchParams.get('filterByFormula')?.includes('2027-01');
            return Reply.json({ records: name === 'Charges' && forJanuary ? [] : api.rows[name] });
          }
          if (request.method === 'POST') {
            airWrites++;
            const { fields } = (await request.json()) as { fields: object };
            return Reply.json({ id: 'recCreated' + airWrites, fields });
          }
        }
        throw Error('Unexpected outbound call');
      },
    };
    const options = (revision: string): MiniflareOptions => ({
      workers: [
        {
          ...common,
          name: owner,
          serviceBindings: { RENT_GENERATOR: consumer },
          script: scripts[0]!,
          kvNamespaces: ['SESSION_KV'],
          durableObjects: {
            CONFIRM_LOCK: { className: 'ConfirmLock', useSQLite: true },
            RENT_SELECTOR: { className: 'StagingSelector', useSQLite: true },
          },
        },
        {
          ...common,
          name: consumer,
          script: scripts[1]!,
          bindings: { ...common.bindings, RENT_RELEASE: revision },
          durableObjects: {
            RENT_SELECTOR: { className: 'StagingSelector', scriptName: owner, useSQLite: true },
          },
        },
      ],
    });
    mf = new Miniflare(options(release));
    const db = (await mf.getD1Database('RENT_DB', owner)) as unknown as D1Database;
    await importSnapshot(db, snapshot, { now: stamp });
    const control = async (body?: object) => {
      const bot = await mf!.getWorker(owner);
      return bot.fetch(botUrl + '/__rental', {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + secret },
        body: body ? JSON.stringify(body) : undefined,
      });
    };
    const change = async (action: string, generation: number, backend?: string) => {
      const res = await control({ action, generation, backend });
      expect(res.status, action).toBe(200);
      return res.json();
    };
    const gen = async () => {
      const worker = await mf!.getWorker(consumer);
      const run = await worker.scheduled({
        scheduledTime: new Date(Date.UTC(2026, 11, 15)),
        cron: '0 0 15 * *',
      });
      expect(run.outcome).toBe('ok');
    };
    let seq = 10;
    const send = async (input: string, button = false, id = ++seq) => {
      const bot = await mf!.getWorker(owner);
      const from = { id: 1234, first_name: 'Demo', is_bot: false };
      const message = {
        message_id: id,
        from,
        chat: { id: 1234, type: 'private' },
        date: Math.floor(Date.now() / 1000) + 2,
      };
      const update = button
        ? { callback_query: { id: 'q' + id, from, message, data: input, chat_instance: 'test' } }
        : {
            message: {
              ...message,
              text: input,
              entities: input.startsWith('/')
                ? [{ type: 'bot_command', offset: 0, length: input.length }]
                : [],
            },
          };
      const res = await bot.fetch(botUrl, {
        method: 'POST',
        headers: { 'X-Telegram-Bot-Api-Secret-Token': token },
        body: JSON.stringify({ ...update, update_id: id }),
      });
      expect(res.status, input).toBe(200);
      if (pending) pending--;
      return replies.at(-1)!;
    };
    const button = (part: string) => {
      const found = replies
        .at(-1)
        ?.reply_markup?.inline_keyboard.flat()
        .find((b) => b.callback_data.includes(part));
      expect(found, part).toBeDefined();
      return found!.callback_data;
    };
    const review = async () => {
      await send('/pay');
      const pick = button('tenancy:recLease1');
      await send(pick, true);
      await send(button('charge:recBill1M12'), true);
      await send('1.01');
      await send(button('method:Cash'), true);
      await send(button('date:'), true);
      return button('confirm:yes:');
    };
    await change('init', 0);
    pending = 1;
    expect((await control({ action: 'resume', generation: 1 })).ok).toBe(false);
    expect((await send('/pay')).text).toMatch(/paused/i);
    expect(airReads).toBe(0);
    await change('resume', 1);
    const stale = await review();
    await gen();
    expect(airWrites).toBeGreaterThan(0);
    const initialReads = airReads,
      initialWrites = airWrites;
    await change('pause', 1);
    await mf.setOptions(options('e'.repeat(40)));
    expect((await control({ action: 'select', generation: 1, backend: 'd1' })).ok).toBe(false);
    expect(await (await control()).json()).toMatchObject({
      paused: true,
      backend: 'airtable',
      generation: 1,
    });
    await mf.setOptions(options(release));
    await change('select', 1, 'd1');
    await change('resume', 2);
    expect((await send(stale, true)).text).toMatch(/expired/i);
    const confirm = await review();
    const receipt = await send(confirm, true);
    expect(receipt.text).toContain('Receipt rec');
    expect(receipt.text).not.toContain('Airtable');
    await send(confirm, true, seq);
    await gen();
    expect([airReads, airWrites]).toEqual([initialReads, initialWrites]);
    const counts = async () => {
      const current = (await mf!.getD1Database('RENT_DB', owner)) as unknown as D1Database;
      return current
        .prepare('SELECT (SELECT count(*) FROM payments) AS paid,(SELECT count(*) FROM charges) AS bills')
        .first();
    };
    expect(await counts()).toEqual({ paid: 5, bills: 18 });
    await change('pause', 2);
    await change('select', 2, 'airtable');
    await change('resume', 3);
    expect((await send(stale, true)).text).toMatch(/expired/i);
    const fresh = await review();
    expect((await send(fresh, true)).text).toContain('https://airtable.com/');
    expect(airWrites).toBe(initialWrites + 1);
    expect(await counts()).toEqual({ paid: 5, bills: 18 });
    const report = await (await control()).text();
    expect(report).not.toMatch(/recLease1|Resident|1\.01|recBill/);
    expect(JSON.parse(report)).toMatchObject({
      backend: 'airtable',
      generation: 3,
      active: 0,
      paused: false,
    });
    await change('pause', 3);
    await change('select', 3, 'd1');
    await change('resume', 4);
    await send('/pay');
    const oldButton = button('tenancy:recLease1');
    await change('pause', 4);
    expect((await control({ action: 'reserve', generation: 4, release })).ok).toBe(true);
    const unavailable = (await mf.getD1Database('RENT_DB', owner)) as unknown as D1Database;
    await unavailable.prepare('UPDATE rehearsal SET sealed=0').run();
    expect((await control({ action: 'complete', generation: 4 })).ok).toBe(false);
    const recovery = { action: 'recover-airtable', generation: 4, deployment: release, inspected: true };
    for (const invalid of [{ generation: 3 }, { deployment: 'e'.repeat(40) }, { inspected: false }])
      expect((await control({ ...recovery, ...invalid })).ok).toBe(false);
    pending = 1;
    expect((await control(recovery)).ok).toBe(false);
    await send('/help');
    await mf.setOptions(options('e'.repeat(40)));
    expect((await control(recovery)).ok).toBe(false);
    await mf.setOptions(options(release));
    denyProbe = true;
    expect((await control(recovery)).ok).toBe(false);
    expect(await (await control()).json()).toMatchObject({
      paused: true,
      generation: 4,
      backend: 'd1',
      deployment: release,
    });
    denyProbe = false;
    probes = 0;
    const recovered = await control(recovery);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      paused: true,
      generation: 5,
      backend: 'airtable',
      active: 0,
    });
    expect(probes).toBeGreaterThanOrEqual(2);
    expect((await control(recovery)).ok).toBe(false);
    await change('resume', 5);
    expect((await send(oldButton, true)).text).toMatch(/expired/i);
    expect(await counts()).toEqual({ paid: 5, bills: 18 });
  } finally {
    await mf?.dispose();
    rmSync(folder, { recursive: true, force: true });
  }
}, 90000);

it('M07 offers no switch back to a legacy deployment', () => {
  expect(Object.keys(JSON.parse(read('charge-generator/wrangler.jsonc')).env)).toEqual(['fictional']);
  expect(read('payment-worker/wrangler.toml')).not.toMatch(/env\.(staging|airtable)/);
});
