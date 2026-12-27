import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { mainScript } from './private-files';
import { check } from './rental-records';
import { closedConfigs, fenceConfigs, journalSpec, names, guardRelease } from './production-release';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const pair = z
  .array(z.string().uuid())
  .length(2)
  .refine((v) => v[0] !== v[1]);
const requestSchema = z.object({
  action: z.enum(['fence', 'install', 'verify', 'open', 'enable-billing', 'close']),
  confirmation: z.string(),
  ref: z.literal('refs/heads/main'),
  sha,
  expected: pair,
  generation: z.number().int().nonnegative().safe(),
  maintenance: z.literal('frozen'),
  spec: journalSpec.optional(),
});
type Request = z.infer<typeof requestSchema>;
type State = {
  paused: boolean;
  generation: number;
  active: number;
  pending: number;
  billingEnabled?: boolean;
};
type Driver = {
  versions(): Promise<string[]>;
  inspect(): Promise<State>;
  publish(name: (typeof names)[number]): Promise<void>;
  control(action: 'open' | 'enable-billing' | 'close'): Promise<void>;
};
const same = (left: string[], right: string[]) =>
  left.length === right.length && left.every((value, i) => value === right[i]);

const readinessChecks = 12;
const waitForCloudflare = (): Promise<unknown> => setTimeout(5000);

async function waitUntilReady(driver: Driver, wait: () => Promise<unknown>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await driver.inspect();
    } catch (error) {
      if (attempt === readinessChecks) throw error;
      console.log(`Readiness check ${attempt} of ${readinessChecks} did not pass. Checking again.`);
      await wait();
    }
  }
}

export async function runCutover(raw: unknown, driver: Driver, wait = waitForCloudflare) {
  const { action, confirmation, spec, sha, expected, generation } = requestSchema.parse(raw);
  check(confirmation === 'production-' + action, 'confirmation');
  if (action !== 'fence' && action !== 'close') check(spec?.release === sha, 'release');
  let current = pair.parse(await driver.versions());
  check(same(current, expected), 'unexpected production versions');
  if (action === 'close') {
    await driver.control('close');
    return;
  }
  const deploying = action === 'fence' || action === 'install';
  if (deploying) {
    for (const [i, name] of names.entries()) {
      await driver.publish(name);
      const next = pair.parse(await driver.versions());
      check(next[i] !== current[i] && next[1 - i] === current[1 - i], 'mixed deployment');
      current = next;
    }
    if (action === 'fence') return;
  }
  const state = action === 'install' ? await waitUntilReady(driver, wait) : await driver.inspect();
  check(same(current, await driver.versions()), 'versions changed');
  if (action === 'verify') return;
  check(state.generation === generation && state.active === 0, 'busy or stale');
  if (action === 'enable-billing') {
    check(!state.paused && !state.billingEnabled && state.pending === 0, 'billing not ready');
  } else {
    guardRelease(
      names.map((name, i) => ({ name, version: current[i]!, active: state.active, closed: state.paused })),
      current,
      state.pending,
    );
    if (action === 'install') return;
  }
  await driver.control(action);
}

const credentials = z.object({
  CLOUDFLARE_ACCOUNT_ID: z.string().regex(/^[a-f0-9]{32}$/),
  CLOUDFLARE_API_TOKEN: z.string().min(1),
  PRODUCTION_CONTROL: z.string().min(32),
  PRODUCTION_PAYMENT_BOT_URL: z.string().regex(/^https:\/\/payment-bot\.[a-z0-9-]+\.workers\.dev\/?$/),
  PRODUCTION_CF_ACCESS_CLIENT_ID: z.string().min(1),
  PRODUCTION_CF_ACCESS_CLIENT_SECRET: z.string().min(1),
});
type Credentials = z.infer<typeof credentials>;
const status = z.object({
  generation: z.number().int().nonnegative(),
  paused: z.boolean(),
  active: z.number().int().nonnegative(),
  billingEnabled: z.boolean().optional(),
});
const settings = z.object({
  bindings: z.array(
    z.object({ type: z.string(), name: z.string(), text: z.string().optional(), id: z.string().optional() }),
  ),
});

export function productionDriver(
  request: Request,
  env: Credentials,
  send: typeof fetch = fetch,
  deploy = publish,
) {
  const { action, sha, spec, generation, expected } = request;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const bot = new URL(env.PRODUCTION_PAYMENT_BOT_URL);
  const billing = bot.origin.replace('://payment-bot.', '://charge-generator.');
  const control = env.PRODUCTION_CONTROL;
  if (spec) check(spec.account === account && spec.webhook === bot.href, 'wrong account or webhook');
  const configs = action === 'fence' ? fenceConfigs(account, sha) : spec && closedConfigs('journal', spec);
  const headers = {
    'CF-Access-Client-Id': env.PRODUCTION_CF_ACCESS_CLIENT_ID,
    'CF-Access-Client-Secret': env.PRODUCTION_CF_ACCESS_CLIENT_SECRET,
    Authorization: 'Bearer ' + control,
  };
  async function json(url: string, headers: Record<string, string>, body?: object) {
    const response = await send(url, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    check(response.ok, 'unavailable');
    return z.record(z.unknown()).parse(await response.json());
  }
  async function cf(name: string, path: string) {
    const reply = await json(
      'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/scripts/' + name + '/' + path,
      { Authorization: 'Bearer ' + env.CLOUDFLARE_API_TOKEN },
    );
    check(reply.success === true, 'metadata');
    return reply.result;
  }
  const versions = async () =>
    Promise.all(
      names.map(async (name) => {
        const deployments = z
          .object({
            deployments: z
              .array(
                z.object({
                  versions: z.array(z.object({ percentage: z.number(), version_id: z.string().uuid() })),
                }),
              )
              .nonempty(),
          })
          .parse(await cf(name, 'deployments')).deployments;
        const [current, ...others] = deployments[0].versions;
        check(current?.percentage === 100 && !others.length, 'split traffic');
        return current.version_id;
      }),
    );
  async function bindings(name: string) {
    return settings.parse(await cf(name, 'settings')).bindings;
  }
  const botControl = (body?: object) =>
    json(bot.origin + '/__maintenance' + (body ? '' : '?verify=1'), headers, body);
  return {
    versions,
    async publish(name) {
      check(configs, 'configuration');
      const index = names.indexOf(name);
      if (action === 'install') {
        for (const pending of names.slice(index)) {
          const current = await bindings(pending);
          check(
            current.some((b) => b.name === 'PRODUCTION_FENCED' && b.text === '1') &&
              !current.some((b) => b.type === 'd1' || /^(AIRTABLE_|ARCHIVE_|RENT_)/.test(b.name)),
            'fence and retire old bindings first',
          );
          const required =
            pending === names[0]
              ? ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'AUTHORIZED_USER_ID']
              : ['DISCORD_WEBHOOK_URL', 'RUN_TOKEN'];
          check(
            required.every((k) => current.some((b) => b.name === k)),
            'missing secret',
          );
        }
      }
      deploy(configs[index]!, env);
      const result = await bindings(name);
      const has = (key: string, value: string) => result.some((b) => b.name === key && b.text === value);
      check(
        has('PRODUCTION_RELEASE', sha) && result.some((b) => b.name === 'PRODUCTION_GATE'),
        'release bindings',
      );
      if (action === 'fence')
        check(has('PRODUCTION_FENCED', '1') && !result.some((b) => b.type === 'd1'), 'fence failed');
      else
        check(
          spec &&
            has('PRODUCTION_BACKUP', spec.backup) &&
            result.some((b) => b.name === 'PRODUCTION_DB' && b.type === 'd1' && b.id === spec.database),
          'database binding',
        );
    },
    async inspect() {
      check(spec, 'configuration');
      const [local, peer, live] = await Promise.all([
        botControl(),
        json(billing + '/__maintenance?verify=1', headers),
        versions(),
      ]);
      const state = status.parse(local);
      const identity = z.record(z.unknown()).parse(local.identity);
      for (const [i, info] of [identity, peer].entries()) {
        check(
          info.account === account &&
            info.release === sha &&
            info.imported === spec.importRelease &&
            info.database === spec.database &&
            info.manifest === spec.manifest &&
            info.backup === spec.backup &&
            info.recovery === 'journal' &&
            info.backend === 'd1' &&
            info.version === live[i] &&
            info.gate &&
            info.gate === identity.gate,
          'wrong pair',
        );
      }
      check(
        local.revision === peer.revision &&
          Number.isSafeInteger(local.revision) &&
          state.paused === peer.paused &&
          state.generation === peer.generation,
        'inconsistent pair',
      );
      z
        .object({
          period: z.string(),
          conflicts: z.literal(0),
          bills: z.number().int().nonnegative(),
          cents: z.number().int().nonnegative().safe(),
        })
        .parse(peer.preview);
      const amount = z.number().int().nonnegative().safe();
      z
        .object({
          records: amount,
          billed: amount,
          paid: amount,
          charges: amount,
          payments: amount,
          journal: amount,
          properties: amount.optional(),
          rooms: amount.optional(),
          tenancies: amount.optional(),
          tenants: amount.optional(),
          rent_changes: amount.optional(),
        })
        .parse(local.totals);
      const pending = z.number().int().nonnegative().parse(local.queue);
      console.log({
        versions: live,
        generation: state.generation,
        paused: state.paused,
        active: state.active,
        billingEnabled: state.billingEnabled ?? false,
        pending,
        revision: local.revision,
        verified: true,
      });
      return { ...state, pending };
    },
    async control(command) {
      const body =
        command === 'close'
          ? { action: command, generation }
          : {
              action: command,
              generation,
              botVersion: expected[0],
              billingVersion: expected[1],
              release: sha,
              database: spec!.database,
              manifest: spec!.manifest,
              backup: spec!.backup,
            };
      const result = status.parse(await botControl(body));
      check(
        command === 'close'
          ? result.paused
          : !result.paused && result.generation === (command === 'open' ? generation + 1 : generation),
        'unexpected state',
      );
      if (command !== 'close')
        check(result.billingEnabled === (command === 'enable-billing'), 'unexpected billing');
      console.log(result);
    },
  } satisfies Driver;
}
function publish(config: ReturnType<typeof fenceConfigs>[number], env: Credentials) {
  const folder = mkdtempSync(join(tmpdir(), 'rent-release-'));
  try {
    const file = join(folder, 'wrangler.json'),
      secret = join(folder, 'secrets.json');
    writeFileSync(file, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    writeFileSync(secret, JSON.stringify({ PRODUCTION_CONTROL: env.PRODUCTION_CONTROL }), {
      flag: 'wx',
      mode: 0o600,
    });
    execFileSync(
      './node_modules/.bin/wrangler',
      ['deploy', '--config', file, '--secrets-file', secret, '--message', config.vars.PRODUCTION_RELEASE!],
      {
        cwd: config.name === names[0] ? 'payment-worker' : 'charge-generator',
        stdio: 'pipe',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          CI: 'true',
          WRANGLER_SEND_METRICS: 'false',
          CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
          CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
        },
      },
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
async function main() {
  const env = process.env;
  check(
    env.GITHUB_ACTIONS === 'true' &&
      env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
      env.GITHUB_SHA === env.APPROVED_RELEASE,
    'manual main release only',
  );
  const request = requestSchema.parse({
    action: env.ACTION,
    confirmation: env.CONFIRMATION,
    ref: env.GITHUB_REF,
    sha: env.GITHUB_SHA,
    maintenance: env.PRODUCTION_MAINTENANCE,
    expected: [env.BOT_VERSION, env.GENERATOR_VERSION],
    generation: Number(env.GENERATION),
    spec:
      env.ACTION === 'close' || env.ACTION === 'fence'
        ? undefined
        : { ...JSON.parse(env.CUTOVER_CONFIG ?? ''), release: env.GITHUB_SHA },
  });
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim().split(/\s/)[0];
  check(
    git('rev-parse', 'HEAD') === request.sha && git('ls-remote', 'origin', 'refs/heads/main') === request.sha,
    'main changed',
  );
  await runCutover(request, productionDriver(request, credentials.parse(env)));
}
if (mainScript(import.meta.url))
  main().catch(() => {
    console.error('Production action stopped. Verify both versions and maintenance state before retrying.');
    process.exitCode = 1;
  });
