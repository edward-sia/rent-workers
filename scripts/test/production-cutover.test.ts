import { execFileSync } from 'node:child_process';
import { realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Miniflare, Response as Reply, type MiniflareOptions } from 'miniflare';
import { drainPending, holdMessage, readHeld } from '../pending-messages';
import { randomBytes } from 'node:crypto';
import { it, expect } from 'vitest';
import { TABLES } from '@rent/airtable-client';
import { archiveConfig, input, target, release } from './production-fixture';
import { initializeArchive, archiveRequest, restoreArchive } from '../recovery-archive';
import { saveCheckpoint, readRecovery } from '../recover-live';
import { productionDriver, runCutover } from '../cutover';
import { confirmBackup } from '../cutover-backup';
import { stageProduction } from '../live-migration';
import { digest } from '../rental-snapshot';
import { guardRelease, closedConfigs, guardLegacy } from '../production-release';
import type { D1Database } from '@cloudflare/workers-types';

const bot = 'payment-bot',
  generator = 'charge-generator',
  secret = 's'.repeat(40),
  key = 'k'.repeat(40);
const botId = '12345678-abcd-4123-8123-123456789abc',
  billingId = 'abcdef01-1234-4123-8123-123456789abc';
it('stops ordinary releases before either deploy if maintenance or a protected binding exists', () => {
  const legacy = ['AIRTABLE_BASE_ID', 'AIRTABLE_TOKEN'];
  expect(guardLegacy([legacy, legacy], '')).toBe(true);
  for (const list of [
    [],
    ['APP_VERSION'],
    [...legacy, 'PRODUCTION_GATE'],
    [...legacy, 'RENT_DB'],
    [...legacy, 'PRODUCTION_DB'],
  ])
    expect(() => guardLegacy([legacy, list], '')).toThrow();
  expect(() => guardLegacy([legacy, legacy], 'hold')).toThrow();
  const workflow = readFileSync('.github/workflows/deploy-production.yml', 'utf8');
  expect(workflow).toMatch(/production-release.ts[\s\S]+Deploy charge-generator production/);
  expect(workflow).toContain('drop_pending_updates: false');
});
it('prepares fixed A and B, or an emergency stop, without reusing staging bindings', () => {
  const spec = {
    ...target,
    manifest: 'd'.repeat(64),
    username: 'ExampleBot',
    portfolio: true,
    webhook: 'https://payment-bot.demo.workers.dev/',
  };
  for (const mode of ['d1', 'airtable', 'closed'] as const) {
    const [owner, consumer] = closedConfigs(mode, spec);
    expect(owner.name).toBe(bot);
    expect(consumer.name).toBe(generator);
    expect(owner.vars.TELEGRAM_BOT_USERNAME).toBe('ExampleBot');
    expect(owner.vars.PORTFOLIO_ENABLED).toBe('true');
    expect(owner.kv_namespaces[0]?.binding).toBe('SESSION_KV');
    expect(owner.migrations.map((m) => m.new_sqlite_classes)).toEqual([['ConfirmLock'], ['ProductionGate']]);
    expect(consumer.triggers.crons).toEqual(mode === 'closed' ? [] : ['0 0 15 * *']);
    for (const worker of [owner, consumer]) {
      expect(worker.main).toContain('production-' + mode + '.ts');
      expect(worker.d1_databases).toHaveLength(mode === 'd1' ? 1 : 0);
      expect('AIRTABLE_BASE_ID' in worker.vars).toBe(mode === 'airtable');
      expect(JSON.stringify(worker)).not.toContain('staging');
    }
  }
  expect(() => closedConfigs('d1', { ...spec, name: 'rent-candidate' })).toThrow();
});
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
it.each(['d1', 'journal'] as const)('requires paired approval for %s, scopes callbacks and fails closed', async (mode) => {
  const journal = mode === 'journal';
  const folder = mkdtempSync(join(tmpdir(), 'fixed-production-'));
  let mf: Miniflare | undefined;
  try {
    const f = await input();
    const archive = join(folder, 'recovery.sqlite');
    const remote = archiveConfig(f);
    let inaccessible = false;
    const spec = {
      ...target,
      manifest: digest(f.data),
      username: 'ExampleBot',
      portfolio: true,
      webhook: 'https://payment-bot.demo.workers.dev/',
    };
    let proof = { backup: '1'.repeat(64), importRelease: release };
    function build(mode: 'd1' | 'airtable' | 'closed' | 'journal') {
      const configs = closedConfigs(mode, mode === 'journal' ? { ...spec, ...proof } : spec);
      return ['payment-worker', 'charge-generator'].map((dir, i) => {
        const dest = join(folder, mode, dir);
        const file = join(folder, dir + '.json');
        writeFileSync(file, JSON.stringify(configs[i]));
        execFileSync(
          './node_modules/.bin/wrangler',
          ['deploy', '--config', file, '--dry-run', '--outdir', dest],
          { cwd: dir, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' }, stdio: 'pipe' },
        );
        return readFileSync(join(dest, 'production-' + mode + '.js'), 'utf8');
      });
    }
    let scripts = build(mode);
    let pendingUpdates = 0;
    let onWebhook: (() => Promise<void>) | undefined;
    let generatorBindings: Record<string, string> = {};
    const replies: { text?: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }[] =
      [];
    const buttonFor = (part: string) =>
      replies
        .at(-1)!
        .reply_markup!.inline_keyboard.flat()
        .find((b) => b.callback_data.includes(part))!.callback_data;
    let onNotify: (() => Promise<void>) | undefined;
    const common = {
      modules: true as const,
      compatibilityDate: '2024-12-30',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { PRODUCTION_DB: 'fictional' },
      outboundService: async (req: import('miniflare').Request) => {
        const host = new URL(req.url).hostname;
        if (host === 'archive.invalid') {
          if (inaccessible) return new Reply(null, { status: 503 });
          const res = await archiveRequest(
            req.url.endsWith('/other') ? archive + '-other' : archive,
            remote.ARCHIVE_TOKEN,
            new Request(req.url, {
              method: req.method,
              headers: { Authorization: req.headers.get('Authorization') ?? '' },
              body: await req.text(),
            }),
          );
          return new Reply(await res.text(), { status: res.status });
        }
        if (host === 'api.telegram.org') {
          if (req.url.endsWith('/getWebhookInfo')) {
            await onWebhook?.();
            return Reply.json({
              ok: true,
              result: { url: spec.webhook, pending_update_count: pendingUpdates },
            });
          }
          replies.push((await req.json()) as (typeof replies)[number]);
          return Reply.json({ ok: true, result: { message_id: 7 } });
        }
        if (host === 'discord.invalid') {
          await onNotify?.();
          return new Reply(null, { status: 204 });
        }
        throw Error('Unexpected service');
      },
    };
    const bindings = {
      ...(journal ? { PRODUCTION_BACKUP: proof.backup, PRODUCTION_IMPORT_RELEASE: release } : {}),
      PRODUCTION_RELEASE: release,
      PRODUCTION_DATABASE: target.database,
      PRODUCTION_MANIFEST: digest(f.data),
      PRODUCTION_CONTROL: key,
      PRODUCTION_ACCOUNT: target.account,
      PRODUCTION_WEBHOOK: spec.webhook,
      TELEGRAM_BOT_USERNAME: spec.username,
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
          bindings: {
            ...bindings,
            ...generatorBindings,
            APP_VERSION: { id: version },
            PRODUCTION_RELEASE: other,
          },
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
    const send = async (id: number, cb?: string, text = '/pay') => {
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
            message: {
              ...message,
              text,
              entities: text.startsWith('/')
                ? [{ type: 'bot_command', offset: 0, length: text.length }]
                : [],
            },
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
    expect((await (await mf.getWorker(bot)).fetch(root, { method: 'POST' })).ok).toBe(false);
    expect((await control(open)).ok).toBe(false);
    const db = (await mf.getD1Database('PRODUCTION_DB', bot)) as unknown as D1Database;
    const imported = await stageProduction(db, f);
    if (journal) {
      expect((await control(open)).ok).toBe(false);
      const current = (await mf.getD1Database('PRODUCTION_DB', bot)) as unknown as D1Database;
      const backupKey = randomBytes(32);
      const file = saveCheckpoint(realpathSync(folder), await readRecovery(current), backupKey);
      proof = await confirmBackup(current, imported, file, backupKey);
      Object.assign(bindings, { PRODUCTION_BACKUP: proof.backup });
      Object.assign(open, { backup: proof.backup });
      generatorBindings = { PRODUCTION_BACKUP: '8'.repeat(64) };
      await mf.setOptions(config());
      expect((await control(open)).ok).toBe(false);
      generatorBindings = {};
      await mf.setOptions(config());
      expect((await control({ ...open, backup: '0'.repeat(64) })).ok).toBe(false);
      const verify = {
        action: 'verify',
        confirmation: 'production-verify',
        expected: [botId, billingId],
        generation: 0,
        sha: release,
        ref: 'refs/heads/main',
        maintenance: 'frozen',
        spec: { ...spec, ...proof },
      } as const;
      const driver = productionDriver(
        { ...verify, expected: [botId, billingId] },
        {
          CLOUDFLARE_ACCOUNT_ID: target.account,
          CLOUDFLARE_API_TOKEN: 'demo',
          PRODUCTION_CONTROL: key,
          PRODUCTION_PAYMENT_BOT_URL: spec.webhook,
          PRODUCTION_CF_ACCESS_CLIENT_ID: 'demo',
          PRODUCTION_CF_ACCESS_CLIENT_SECRET: 'demo',
        },
        async (url, options) => {
          const endpoint = new URL(String(url));
          expect(options?.method).toBe('GET');
          if (endpoint.hostname === 'api.cloudflare.com') {
            const version_id = endpoint.pathname.includes(bot) ? botId : billingId;
            return Response.json({
              success: true,
              result: { deployments: [{ versions: [{ percentage: 100, version_id }] }] },
            });
          }
          const service = endpoint.hostname.startsWith(bot) ? bot : generator;
          expect(endpoint.pathname).toBe('/__maintenance');
          const response = await (
            await mf!.getWorker(service)
          ).fetch(endpoint.href, { headers: options?.headers as Record<string, string> });
          const result = (await response.json()) as Record<string, unknown>;
          if (service === bot)
            expect(result.totals).toMatchObject({
              records: 32,
              charges: 15,
              payments: 4,
              billed: 1050000,
              paid: 280000,
              journal: 0,
            });
          else expect(result.preview).toMatchObject({ conflicts: 0 });
          return Response.json(result, { status: response.status });
        },
        () => {
          throw Error('verify must not publish');
        },
      );
      await runCutover(verify, driver);
      expect((await control()).status).toBe(200);
      expect((await send(1)).status).toBe(503);
    } else {
      await initializeArchive(archive, await readRecovery(db), remote, imported.baseline);
      Object.assign(bindings, remote);
      await mf.setOptions(config('b'.repeat(40)));
      expect((await control(open)).ok).toBe(false);
      await mf.setOptions(config());
      expect((await control({ ...open, botVersion: billingId })).ok).toBe(false);
      expect((await control({ ...open, action: 'select', backend: 'airtable' })).ok).toBe(false);
      inaccessible = true;
      expect((await control(open)).ok, 'unavailable independent archive').toBe(false);
      inaccessible = false;
      Reflect.deleteProperty(bindings, 'ARCHIVE_KEY');
      await mf.setOptions(config());
      expect((await control(open)).ok, 'missing independent archive key').toBe(false);
      Object.assign(bindings, remote);
      await mf.setOptions(config());
      const alternate = { ...remote, ARCHIVE_URL: 'https://archive.invalid/other' };
      await initializeArchive(
        archive + '-other',
        await readRecovery((await mf.getD1Database('PRODUCTION_DB', bot)) as unknown as D1Database),
        alternate,
        imported.baseline,
      );
      generatorBindings = { ARCHIVE_URL: alternate.ARCHIVE_URL };
      await mf.setOptions(config());
      expect((await control(open)).ok, 'different archives').toBe(false);
      generatorBindings = {};
      await mf.setOptions(config());
    }
    const held = mkdtempSync(join(folder, 'held-'));
    const holdKey = randomBytes(32);
    const queue = [
      { update_id: 101, message: { text: '/pay' } },
      { update_id: 102, callback_query: { data: 'confirm:yes:expired' } },
    ];
    pendingUpdates = queue.length;
    expect((await control(open)).ok).toBe(false);
    const pauseDelivery = async () => {
      await drainPending(
        async (offset) => {
          if (offset !== undefined) while (queue.length && queue[0]!.update_id < offset) queue.shift();
          return [...queue];
        },
        async (item) => holdMessage(held, bot, holdKey, item),
      );
    };
    await pauseDelivery();
    queue.push({ update_id: 103, message: { text: '1.01' } });
    pendingUpdates = queue.length;
    expect((await control(open)).ok).toBe(false);
    await pauseDelivery();
    pendingUpdates = queue.length;
    expect(readHeld(held, bot, holdKey).map((u) => u.update_id)).toEqual([101, 102, 103]);
    expect(replies).toHaveLength(0);
    expect((await control(open)).ok).toBe(true);
    expect((await send(2)).status).toBe(200);
    const button = buttonFor('tenancy:recLease1');
    expect(button).toMatch(/^g1:/);
    const count = replies.length;
    await send(2);
    expect(replies.length).toBe(count);
    await send(3, 'tenancy:recLease1');
    expect(replies.at(-1)?.text).toMatch(/expired/i);
    const run = async () =>
      (await mf!.getWorker(generator)).fetch(root + '/run', {
        headers: { Authorization: 'Bearer ' + bindings.RUN_TOKEN },
      });
    await send(10);
    await send(11, buttonFor('tenancy:recLease1'));
    await send(12, buttonFor('charge:recBill1M12'));
    await send(13, undefined, '1.01');
    await send(14, buttonFor('method:Cash'));
    await send(15, buttonFor('date:'));
    const yes = buttonFor('confirm:yes:');
    Object.assign(bindings, { RENT_DB: 'wrong' });
    await mf.setOptions(config());
    expect((await send(16, yes)).status).toBe(503);
    Reflect.deleteProperty(bindings, 'RENT_DB');
    await mf.setOptions(config());
    await send(16, yes);
    expect(replies.at(-1)?.text).toContain('Receipt rec');
    await send(16, yes);
    expect(
      await (
        await mf.getD1Database('PRODUCTION_DB', bot)
      )
        .prepare('SELECT count(*) n FROM payments WHERE amount_cents=101')
        .first('n'),
    ).toBe(1);
    if (journal) {
      expect((await run()).status).toBe(503);
      const startBilling = { ...open, generation: 1, action: 'enable-billing' };
      expect((await control({ ...startBilling, generation: 0 })).ok).toBe(false);
      expect((await control({ ...startBilling, billingVersion: botId })).ok).toBe(false);
      expect((await control(startBilling)).ok).toBe(true);
      const snapshot = await readRecovery(
        (await mf.getD1Database('PRODUCTION_DB', bot)) as unknown as D1Database,
      );
      expect(snapshot.changes.filter((c) => c.table === 'payments')).toHaveLength(1);
    }
    let started!: () => void, releaseJob!: () => void;
    const pending = new Promise<void>((r) => (started = r));
    const done = new Promise<void>((r) => (releaseJob = r));
    onNotify = () => {
      started();
      return done;
    };
    const cron = (await mf.getWorker(generator)).scheduled({ scheduledTime: f.now, cron: '0 0 15 * *' });
    await pending;
    expect((await run()).status).toBe(503);
    expect(await (await control()).json()).toMatchObject({ active: 1 });
    releaseJob();
    expect((await cron).outcome).toBe('ok');
    onNotify = undefined;
    expect((await run()).ok).toBe(true);
    if (!journal)
      expect(await restoreArchive(archive, remote)).toEqual(
        await readRecovery((await mf.getD1Database('PRODUCTION_DB', bot)) as unknown as D1Database),
      );
    await mf.setOptions(config(release, botId));
    expect((await run()).status).toBe(503);
    await mf.setOptions(config());
    expect((await control({ action: 'close', generation: 1 })).ok).toBe(true);
    expect((await run()).status).toBe(503);
    expect((await control(open)).ok).toBe(false);
    expect((await control({ ...open, generation: 1 })).ok).toBe(true);
    if (journal) expect((await run()).status).toBe(503);
    expect((await send(4, button)).ok).toBe(true);
    expect(replies.at(-1)?.text).toMatch(/expired/i);
    expect((await control({ action: 'close', generation: 2 })).ok).toBe(true);
    let checking!: () => void, complete!: () => void;
    const inProgress = new Promise<void>((r) => (checking = r));
    const proceed = new Promise<void>((r) => (complete = r));
    onWebhook = () => {
      checking();
      return proceed;
    };
    const opening = control({ ...open, generation: 2 });
    await inProgress;
    const closing = await control({ action: 'close', generation: 2 });
    complete();
    onWebhook = undefined;
    expect(closing.ok).toBe(true);
    expect((await opening).ok, 'a concurrent close supersedes an open').toBe(false);
    const closed = (await (await control()).json()) as { generation: number; paused: boolean };
    expect(closed.paused).toBe(true);
    scripts = build('closed');
    await mf.setOptions(config());
    expect((await run()).status).toBe(503);
    expect((await send(5, yes)).status).toBe(503);
    if (journal) return;
    scripts = build('airtable');
    const [fallback] = closedConfigs('airtable', spec);
    const database = fallback.vars.PRODUCTION_DATABASE;
    Object.assign(bindings, {
      PRODUCTION_DATABASE: database,
      AIRTABLE_BASE_ID: database,
      AIRTABLE_TOKEN: 'fictional',
    });
    Object.assign(common, { d1Databases: {} });
    await mf.setOptions(config());
    const fallbackOpen = { ...open, generation: closed.generation, database };
    expect((await control(fallbackOpen)).ok, 'missing mappings').toBe(false);
    const properties = 'tblProperties0001',
      history = 'tblRentChanges001';
    for (const [propertyId, historyId] of [
      [properties, TABLES.PAYMENTS],
      [TABLES.ROOMS, history],
      [history, history],
    ] as const) {
      Object.assign(bindings, { PROPERTIES_TABLE_ID: propertyId, RENT_CHANGES_TABLE_ID: historyId });
      await mf.setOptions(config());
      const worker = await mf.getWorker(generator);
      const billing = await worker.fetch(root + '/__maintenance', {
        headers: { Authorization: 'Bearer ' + key },
      });
      expect(billing.ok, 'generator checks its own history mapping').toBe(historyId === history);
      expect((await control(fallbackOpen)).ok, 'overlapping table IDs').toBe(false);
    }
    Object.assign(bindings, { PROPERTIES_TABLE_ID: properties, RENT_CHANGES_TABLE_ID: history });
    generatorBindings = { RENT_CHANGES_TABLE_ID: 'tblRentChanges002' };
    await mf.setOptions(config());
    expect((await control(fallbackOpen)).ok).toBe(false);
    generatorBindings = {};
    await mf.setOptions(config());
    expect((await control(fallbackOpen)).ok).toBe(true);
    await send(5, yes);
    expect(replies.at(-1)?.text).toMatch(/expired/i);
  } finally {
    await mf?.dispose();
    rmSync(folder, { recursive: true, force: true });
  }
}, 60000);
