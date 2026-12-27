import { readFileSync, rmSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { input, target, release } from './production-fixture';
import { rehearsal } from './rental-fixtures';
import { stageProduction } from '../production-database';
import { readRecovery, saveCheckpoint } from '../recover-live';
import { confirmBackup } from '../cutover-backup';
import { closedConfigs } from '../production-release';
import { runCutover, productionDriver } from '../cutover';
import { verifyDataset } from '@rent/database/selection';

const manifest = 'd'.repeat(64),
  backup = 'e'.repeat(64);
const spec = {
  ...target,
  manifest,
  username: 'ExampleBot',
  webhook: 'https://payment-bot.demo.workers.dev/',
  portfolio: true,
  backup,
  importRelease: release,
};
const versions = ['12345678-abcd-4123-8123-123456789abc', 'abcdef01-1234-4123-8123-123456789abc'];
it('uses only protected manual dispatch and never opens billing on install', () => {
  const workflow = readFileSync('.github/workflows/cutover-production.yml', 'utf8');
  expect(workflow).toContain('workflow_dispatch:');
  expect(workflow).not.toMatch(
    /push:|pull_request:|schedule:|drop_pending_updates|deploy:production|setWebhook|AIRTABLE_TOKEN/,
  );
  for (const required of [
    'refs/heads/main',
    'environment: production',
    'group: production-deploy',
    'cancel-in-progress: false',
    'scripts/cutover.ts',
  ])
    expect(workflow).toContain(required);
});
it('builds a fixed journal pair without archive credentials or staging fallback', () => {
  const pair = closedConfigs('journal', spec);
  for (const worker of pair) {
    expect(worker.main).toContain('production-journal.ts');
    expect(worker.vars).toMatchObject({ PRODUCTION_BACKUP: backup, PRODUCTION_IMPORT_RELEASE: release });
    expect(worker.d1_databases).toEqual([
      { binding: 'PRODUCTION_DB', database_name: target.name, database_id: target.database },
    ]);
    expect(JSON.stringify(worker)).not.toMatch(/AIRTABLE|ARCHIVE|staging/i);
  }
  expect(() => closedConfigs('journal', { ...spec, backup: '' })).toThrow();
});
it('requires a restored matching backup, seals it once and allows a later code release to retain its data identity', async () =>
  rehearsal(async (db) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'cutover-test-'));
    try {
      const f = await input(),
        key = randomBytes(32);
      const loaded = await stageProduction(db, f);
      const snapshot = await readRecovery(db);
      const file = saveCheckpoint(dir, snapshot, key);
      const changed = structuredClone(snapshot);
      changed.rows[0]!.row.name = 'unapproved';
      const invalid = saveCheckpoint(dir, changed, key);
      const scope = { account: target.account, database: target.database, release };
      const binding = { RENT_DB: db, RENT_MANIFEST: loaded.manifest };
      await expect(verifyDataset(binding, [], { ...scope, backup })).rejects.toThrow();
      await expect(confirmBackup(db, loaded, invalid, key)).rejects.toThrow();
      await expect(confirmBackup(db, loaded, file, randomBytes(32))).rejects.toThrow();
      await expect(confirmBackup(db, { ...loaded, revision: 0 }, file, key)).rejects.toThrow();
      const receipt = await confirmBackup(db, loaded, file, key);
      expect(receipt.backup).toMatch(/^[a-f0-9]{64}$/);
      expect(await confirmBackup(db, loaded, file, key)).toEqual(receipt);
      expect((await verifyDataset(binding, [], { ...scope, backup: receipt.backup })).revision).toBe(
        loaded.revision,
      );
      await expect(verifyDataset(binding, [], { ...scope, backup })).rejects.toThrow();
      await expect(
        verifyDataset(binding, [], { ...scope, backup: receipt.backup, release: '8'.repeat(40) }),
      ).rejects.toThrow();
      const other = join(dir, 'other.enc');
      writeFileSync(other, readFileSync(file).subarray(0, 20), { mode: 0o600 });
      await expect(confirmBackup(db, loaded, other, key)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));
function operation(action: string) {
  const calls: string[] = [];
  const state = {
    versions: [...versions],
    generation: 1,
    paused: action !== 'enable-billing',
    active: 0,
    pending: 0,
    billingEnabled: false,
  };
  const request = {
    action,
    confirmation: 'production-' + action,
    expected: versions,
    generation: 1,
    sha: release,
    ref: 'refs/heads/main',
    maintenance: 'frozen',
    spec,
  };
  const driver = {
    async versions() {
      return [...state.versions];
    },
    async inspect() {
      return { ...state };
    },
    async publish(name: string) {
      calls.push(name);
      state.versions[name === 'payment-bot' ? 0 : 1] = crypto.randomUUID();
    },
    async control(name: string) {
      calls.push(name);
      if (name === 'open') {
        state.paused = false;
        state.generation++;
      }
      if (name === 'enable-billing') state.billingEnabled = true;
      if (name === 'close') state.paused = true;
    },
  };
  return { request, driver, state, calls };
}
it('refuses unapproved, stale, mixed, or unfrozen installations before publishing', async () => {
  for (const patch of [
    { ref: 'refs/heads/feature' },
    { maintenance: '' },
    { confirmation: 'production-open' },
    { sha: '9'.repeat(40) },
    { expected: [versions[1], versions[0]] },
    { action: 'unknown' },
  ]) {
    const { request, driver, calls } = operation('install');
    await expect(runCutover({ ...request, ...patch }, driver)).rejects.toThrow();
    expect(calls).toEqual([]);
  }
});
it('installs owner then consumer, stays closed and refuses a changed peer mid-deploy', async () => {
  const { request, driver, calls } = operation('install');
  await runCutover(request, driver);
  expect(calls).toEqual(['payment-bot', 'charge-generator']);
  const other = operation('install');
  const first = other.driver.publish;
  other.driver.publish = async (name) => {
    await first(name);
    other.state.versions[1] = crypto.randomUUID();
  };
  await expect(runCutover(other.request, other.driver)).rejects.toThrow();
  expect(other.calls).toEqual(['payment-bot']);
});
it('checks again while Cloudflare still serves the closed builds after an install', async () => {
  const { request, driver, calls } = operation('install');
  const ready = driver.inspect;
  const wait = vi.fn(async () => {});
  driver.inspect = async () => {
    if (wait.mock.calls.length < 2) throw Error('wrong pair');
    return ready();
  };
  await runCutover(request, driver, wait);
  expect(wait).toHaveBeenCalledTimes(2);
  expect(calls).toEqual(['payment-bot', 'charge-generator']);
});
it('stops an install that never becomes ready, without publishing again or opening', async () => {
  const { request, driver, calls } = operation('install');
  const wait = vi.fn(async () => {});
  driver.inspect = vi.fn(async () => {
    throw Error('wrong pair');
  });
  await expect(runCutover(request, driver, wait)).rejects.toThrow('wrong pair');
  expect(driver.inspect).toHaveBeenCalledTimes(12);
  expect(wait).toHaveBeenCalledTimes(11);
  expect(calls).toEqual(['payment-bot', 'charge-generator']);
});
it('refuses an install at once when the ready pair is open, busy, stale or has queued messages', async () => {
  for (const patch of [{ active: 1 }, { pending: 2 }, { paused: false }, { generation: 2 }]) {
    const { request, driver, calls, state } = operation('install');
    const wait = vi.fn(async () => {});
    Object.assign(state, patch);
    await expect(runCutover(request, driver, wait)).rejects.toThrow();
    expect(wait).not.toHaveBeenCalled();
    expect(calls).toEqual(['payment-bot', 'charge-generator']);
  }
});
it('never waits for readiness when nothing was published', async () => {
  for (const action of ['verify', 'open', 'enable-billing']) {
    const { request, driver, calls } = operation(action);
    const wait = vi.fn(async () => {});
    driver.inspect = async () => {
      throw Error('wrong pair');
    };
    await expect(runCutover(request, driver, wait)).rejects.toThrow('wrong pair');
    expect(wait).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  }
});
it('verifies without activation and requires separate, current approvals for payments and billing', async () => {
  for (const action of ['verify', 'open', 'enable-billing', 'close']) {
    const { request, driver, calls } = operation(action);
    await runCutover(request, driver);
    expect(calls).toEqual(action === 'verify' ? [] : [action]);
  }
  for (const patch of [{ active: 1 }, { pending: 2 }, { paused: false }, { generation: 2 }]) {
    const { request, driver, calls, state } = operation('open');
    Object.assign(state, patch);
    await expect(runCutover(request, driver)).rejects.toThrow();
    expect(calls).toEqual([]);
  }
});

it('publishes only maintenance builds during the fence, then installs the guarded pair from checked settings', async () => {
  const ids = [...versions];
  const installed = new Map<string, { name: string; type: string; text?: string; id?: string }[]>();
  const published: string[] = [];
  let closedReplies = 2;
  const credentials = {
    CLOUDFLARE_ACCOUNT_ID: target.account,
    CLOUDFLARE_API_TOKEN: 'test',
    PRODUCTION_CONTROL: 'k'.repeat(40),
    PRODUCTION_PAYMENT_BOT_URL: spec.webhook,
    PRODUCTION_CF_ACCESS_CLIENT_ID: 'demo',
    PRODUCTION_CF_ACCESS_CLIENT_SECRET: 'demo',
  };
  const send: typeof fetch = async (url, init) => {
    const { hostname, pathname } = new URL(String(url));
    expect(init?.method).toBe('GET');
    const i = pathname.includes('payment-bot') || hostname.startsWith('payment-bot') ? 0 : 1;
    const name = i ? 'charge-generator' : 'payment-bot';
    if (hostname === 'api.cloudflare.com') {
      const result = pathname.endsWith('/settings')
        ? { bindings: installed.get(name) }
        : { deployments: [{ versions: [{ percentage: 100, version_id: ids[i] }] }] };
      return Response.json({ success: true, result });
    }
    if (closedReplies > 0) {
      closedReplies--;
      return new Response(null, { status: 503 });
    }
    const identity = {
      version: ids[i],
      account: target.account,
      release,
      imported: release,
      database: target.database,
      backup,
      manifest,
      backend: 'd1',
      recovery: 'journal',
      gate: 'pair',
    };
    const state = { generation: 0, paused: true, active: 0, revision: 36 };
    return Response.json(
      i
        ? { ...identity, ...state, preview: { period: '2027-01', bills: 3, cents: 215000, conflicts: 0 } }
        : {
            ...state,
            identity,
            queue: 0,
            totals: { records: 32, charges: 15, payments: 4, billed: 1050000, paid: 280000, journal: 0 },
          },
    );
  };
  function dispatch(action: 'fence' | 'install') {
    const request = {
      ...operation(action).request,
      action,
      generation: 0,
      ref: 'refs/heads/main' as const,
      maintenance: 'frozen' as const,
      expected: [...ids],
    };
    const driver = productionDriver(request, credentials, send, (config) => {
      const i = config.name === 'payment-bot' ? 0 : 1;
      ids[i] = crypto.randomUUID();
      published.push(config.main.split('/').at(-1)!);
      const secrets = i
        ? ['DISCORD_WEBHOOK_URL', 'RUN_TOKEN']
        : ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'AUTHORIZED_USER_ID'];
      installed.set(config.name, [
        ...secrets.map((name) => ({ name, type: 'secret_text' })),
        { name: 'PRODUCTION_GATE', type: 'durable_object_namespace' },
        ...Object.entries(config.vars).map(([name, text]) => ({ name, type: 'plain_text', text })),
        ...config.d1_databases.map((d) => ({ name: d.binding, type: 'd1', id: d.database_id })),
      ]);
    });
    return runCutover(request, driver, async () => {});
  }
  await dispatch('fence');
  const gen = installed.get('charge-generator')!;
  gen.push({ name: 'AIRTABLE_TOKEN', type: 'secret_text' });
  await expect(dispatch('install')).rejects.toThrow();
  expect(published).toEqual(['production-closed.ts', 'production-closed.ts']);
  gen.pop();
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await dispatch('install');
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/1050000|280000|215000/);
  } finally {
    logs.mockRestore();
  }
  expect(closedReplies).toBe(0);
  expect(published.slice(2)).toEqual(['production-journal.ts', 'production-journal.ts']);
});
