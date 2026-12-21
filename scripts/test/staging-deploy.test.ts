import { afterEach, expect, it, vi } from 'vitest';
import { deployStaging } from '../staging-deploy';

const publish = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: publish }));
vi.mock('node:fs', async (load) => ({ ...(await load<typeof import('node:fs')>()), writeFileSync: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  publish.mockReset();
});

function rehearsal(
  mode: 'auto' | 'activate' | 'update',
  options = { paused: true, pending: 0, interrupt: false },
) {
  const release = 'a'.repeat(40);
  const id = '12345678-1234-4123-8123-123456789abc';
  const bot = 'https://payment-bot-staging.demo.workers.dev';
  const generator = bot.replace('payment-bot', 'charge-generator');
  const generation = mode === 'update' ? 2 : 0;
  const events: string[] = [];
  const installed = new Set(mode === 'update' ? ['payment-worker', 'charge-generator'] : []);
  const vars = {
    REPLACE_RELEASE: '',
    GITHUB_ACTIONS: 'true',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: release,
    GITHUB_EVENT_NAME: mode === 'auto' ? 'push' : 'workflow_dispatch',
    MODE: mode,
    CONFIRMATION: 'staging-maintenance',
    EXPECTED_GENERATION: String(generation),
    CLOUDFLARE_API_TOKEN: 'demo',
    CLOUDFLARE_ACCOUNT_ID: 'test',
    STAGING_PAYMENT_BOT_URL: bot,
    STAGING_CHARGE_GENERATOR_URL: generator,
    STAGING_TELEGRAM_BOT_TOKEN: 'bot',
    STAGING_TELEGRAM_WEBHOOK_SECRET: 'webhook',
    RENT_D1_ID: id,
    RENT_MANIFEST: 'b'.repeat(64),
    RENT_CONTROL_TOKEN: 'c'.repeat(40),
  };
  for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value);
  publish.mockImplementation((command: string, args: string[], config: { cwd: string }) => {
    if (command === 'git') return release;
    const worker = config.cwd;
    expect(command).toBe('./node_modules/.bin/wrangler');
    expect(args[1]).toBe('--env');
    events.push(worker + ':' + args[2]);
    if (args[2] === 'staging') {
      if (options.interrupt && worker === 'charge-generator') throw Error('interrupted');
      installed.add(worker);
    }
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const cf = (result: unknown) => Response.json({ success: true, result });
      if (url.pathname.endsWith('/settings')) {
        const name = input.includes('payment-bot') ? 'payment-worker' : 'charge-generator';
        return cf({
          bindings: [
            { name: 'AIRTABLE_BASE_ID', text: 'appzRYFa1yW5pQDEW' },
            ...(installed.has(name) ? [{ name: 'RENT_SELECTOR' }, { name: 'RENT_DB', id }] : []),
          ],
        });
      }
      if (input.includes('/d1/database/')) return cf({ name: 'rent-staging' });
      if (input.endsWith('/deployments'))
        return cf({ deployments: [{ versions: [{ percentage: 100, version_id: id }] }] });
      if (input.endsWith('/health')) return Response.json({ ok: true });
      if (input.endsWith('setWebhook')) {
        expect(body.drop_pending_updates).toBe(false);
        events.push('webhook');
        return Response.json({ ok: true });
      }
      if (input.endsWith('getWebhookInfo')) {
        const inMaintenance =
          events.includes('payment-worker:airtable') && !installed.size && mode === 'activate';
        return Response.json({
          ok: true,
          result: { url: bot, pending_update_count: inMaintenance ? 1 : options.pending },
        });
      }
      if (input.endsWith('/__rental')) {
        if (body) events.push(body.action);
        const identity = { selector: 'same', release, version: id };
        return Response.json({
          ...identity,
          identity,
          paused: options.paused,
          active: 0,
          generation,
          backend: 'airtable',
        });
      }
      throw Error('unexpected transport');
    }),
  );
  return events;
}

it('M07 keeps both ordinary deployments and preserves Telegram updates before activation', async () => {
  const events = rehearsal('auto');
  await deployStaging();
  expect(events).toEqual(['payment-worker:airtable', 'charge-generator:airtable', 'webhook']);
});
it('M07 closes legacy traffic before installing the owner and generator, and never resumes', async () => {
  const events = rehearsal('activate');
  await deployStaging();
  expect(events).toEqual([
    'charge-generator:airtable',
    'payment-worker:airtable',
    'payment-worker:staging',
    'charge-generator:staging',
    'init',
  ]);
});
it('M07 refuses a running pair or pending queue before publishing anything', async () => {
  for (const paused of [false, true]) {
    const events = rehearsal('update', { paused, pending: paused ? 1 : 0, interrupt: false });
    await expect(deployStaging()).rejects.toThrow();
    expect(events).toEqual([]);
  }
});
it('M07 retains the deployment reservation if the generator fails', async () => {
  const events = rehearsal('update', { paused: true, pending: 0, interrupt: true });
  await expect(deployStaging()).rejects.toThrow('interrupted');
  expect(events).toEqual(['reserve', 'payment-worker:staging', 'charge-generator:staging']);
});
it('M07 finishes an approved deployment paused after checking both versions', async () => {
  const events = rehearsal('update');
  await deployStaging();
  expect(events).toEqual(['reserve', 'payment-worker:staging', 'charge-generator:staging', 'complete']);
});
