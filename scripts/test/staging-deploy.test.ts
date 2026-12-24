import { afterEach, expect, it, vi } from 'vitest';
import { deploy } from '../deploy-fictional';

const publish = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: publish }));
vi.mock('node:fs', async (load) => ({ ...(await load<typeof import('node:fs')>()), writeFileSync: vi.fn() }));
vi.mock('node:crypto', async (load) => ({
  ...(await load<typeof import('node:crypto')>()),
  createHash: () => ({
    update: () => ({ digest: () => '21b95bad685ffac88807b9a741ed02581a7d0dd4cc68b9fb9ba61600334d63e7' }),
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  publish.mockReset();
});
function rehearsal(failure = '') {
  const release = 'a'.repeat(40);
  const version = '12345678-1234-4123-8123-123456789abc';
  const bot = 'https://payment-bot-staging.demo.workers.dev/';
  const events: string[] = [];
  for (const [key, value] of Object.entries({
    GITHUB_ACTIONS: 'true',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: release,
    CLOUDFLARE_API_TOKEN: 'test',
    CLOUDFLARE_ACCOUNT_ID: 'test',
    RENT_D1_ID: 'fixture',
    STAGING_PAYMENT_BOT_URL: bot,
    STAGING_CHARGE_GENERATOR_URL: bot.replace('payment-bot', 'charge-generator'),
    STAGING_TELEGRAM_BOT_TOKEN: 'bot',
  }))
    vi.stubEnv(key, value);
  publish.mockImplementation((command, args, config) => {
    if (command === 'git') return release;
    expect(args).toEqual([
      'deploy',
      '--env',
      'fictional',
      '--name',
      config.cwd === 'payment-worker' ? 'payment-bot-staging' : 'charge-generator-staging',
    ]);
    events.push(config.cwd);
    if (failure === config.cwd) throw Error('interrupted');
  });
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    expect(init.method ?? 'GET').toBe('GET');
    const reply = (result: object) => Response.json({ ok: true, result });
    if (input.endsWith('/getMe')) return reply({ username: failure === 'bot' ? 'other' : 'ChwqueudciBot' });
    if (input.endsWith('/getWebhookInfo')) {
      events.push('queue');
      return reply({ pending_update_count: failure === 'pending' ? 1 : 0, url: bot });
    }
    if (input.endsWith('/settings'))
      return reply({ bindings: [{ name: 'RENT_DB', id: failure === 'wrong' ? 'other' : 'fixture' }] });
    if (input.endsWith('/deployments'))
      return reply({ deployments: [{ versions: [{ percentage: 100, version_id: version }] }] });
    if (input.endsWith('/health')) {
      const service = input.startsWith(bot) ? 'payment-bot' : 'charge-generator';
      events.push(service + ' verified');
      return Response.json({ ok: true, fictional: true, service, backend: 'd1', version });
    }
    throw Error('unexpected transport');
  });
  return events;
}
it('M07 verifies the bot before publishing billing, then rechecks the queue', async () => {
  const events = rehearsal();
  await deploy();
  expect(events).toEqual([
    'queue',
    'payment-worker',
    'payment-bot verified',
    'charge-generator',
    'charge-generator verified',
    'queue',
  ]);
});
it.each(['pending', 'bot', 'wrong', 'charge-generator'])('M07 stops safely on %s', async (reason) => {
  const events = rehearsal(reason);
  await expect(deploy()).rejects.toThrow();
  expect(events).toEqual(
    {
      pending: ['queue'],
      bot: [],
      wrong: ['queue', 'payment-worker'],
      'charge-generator': ['queue', 'payment-worker', 'payment-bot verified', 'charge-generator'],
    }[reason],
  );
});
