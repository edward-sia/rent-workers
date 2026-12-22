import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw Error('Staging safety check failed');
}

export function deploymentMode(pair: string[][], requested: string) {
  requireSafe(pair.length === 2 && pair.every((keys) => keys.length > 0));
  const installed = pair.some((keys) =>
    keys.some((k) => ['RENT_SELECTOR', 'RENT_DB', 'APP_VERSION', 'RENT_MAINTENANCE'].includes(k)),
  );
  if (requested === 'auto') return installed ? 'hold' : 'airtable';
  if (requested === 'activate' && !installed) return 'activate';
  if (requested === 'update' && installed) return 'update';
  throw Error('Unexpected staging mode');
}

const owner = 'payment-bot-staging',
  consumer = 'charge-generator-staging';
const env = process.env;
function required(name: string) {
  const value = env[name];
  requireSafe(value);
  return value;
}

async function json(url: string, token?: string, body?: object) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  requireSafe(response.ok);
  return z.record(z.unknown()).parse(await response.json());
}
const cf = async (path: string) => {
  const result = await json(
    'https://api.cloudflare.com/client/v4/accounts/' + required('CLOUDFLARE_ACCOUNT_ID') + path,
    required('CLOUDFLARE_API_TOKEN'),
  );
  requireSafe(result.success);
  return z.record(z.unknown()).parse(result.result);
};
const bindings = async (name: string) =>
  z
    .array(z.object({ name: z.string(), text: z.string().optional(), id: z.string().optional() }))
    .parse((await cf('/workers/scripts/' + name + '/settings')).bindings);
const version = async (name: string) => {
  const { deployments } = z
    .object({
      deployments: z
        .array(
          z.object({
            versions: z.array(
              z.object({
                percentage: z.number(),
                version_id: z.string().uuid(),
              }),
            ),
          }),
        )
        .nonempty(),
    })
    .parse(await cf('/workers/scripts/' + name + '/deployments'));
  const versions = deployments[0].versions;
  requireSafe(versions.length === 1 && versions[0]!.percentage === 100);
  return versions[0]!.version_id;
};

export async function deployStaging() {
  requireSafe(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF === 'refs/heads/main');
  const release = z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .parse(env.GITHUB_SHA);
  requireSafe(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() === release);
  const pair = [owner, consumer];
  const initial = await Promise.all(pair.map(bindings));
  const mode = deploymentMode(
    initial.map((list) => list.map((b) => b.name)),
    required('MODE'),
  );
  if (mode === 'hold') {
    console.log('Staging is protected. No deployment requested.');
    return;
  }
  const bot = new URL(required('STAGING_PAYMENT_BOT_URL'));
  const generator = new URL(required('STAGING_CHARGE_GENERATOR_URL'));
  requireSafe(/^https:\/\/payment-bot-staging\.[a-z0-9-]+\.workers\.dev\/$/.test(bot.href));
  requireSafe(generator.href === bot.href.replace(owner, consumer));
  const telegram = 'https://api.telegram.org/bot' + required('STAGING_TELEGRAM_BOT_TOKEN') + '/';
  const queue = async () => {
    const response = await json(telegram + 'getWebhookInfo');
    const { url } = z.object({ url: z.string(), pending_update_count: z.literal(0) }).parse(response.result);
    requireSafe(response.ok === true && new URL(url).href === bot.href);
  };
  const trial = mode !== 'airtable';
  const generation = Number(env.EXPECTED_GENERATION);
  const control = (body?: object) => json(bot.origin + '/__rental', required('RENT_CONTROL_TOKEN'), body);
  const folder = mkdtempSync(join(tmpdir(), 'rent-deploy-'));
  const secret = join(folder, 'control.json');
  try {
    if (trial) {
      requireSafe(
        env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.CONFIRMATION === 'staging-maintenance',
      );
      requireSafe(required('EXPECTED_GENERATION') && Number.isSafeInteger(generation) && generation >= 0);
      const token = required('RENT_CONTROL_TOKEN');
      requireSafe(
        token.length >= 32 &&
          token !== env.STAGING_TELEGRAM_WEBHOOK_SECRET &&
          token !== env.STAGING_TELEGRAM_BOT_TOKEN,
      );
      const id = z.string().uuid().parse(env.RENT_D1_ID);
      requireSafe((await cf('/d1/database/' + id)).name === 'rent-staging');
      z.string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(env.RENT_MANIFEST);
      const recoveringMaintenance =
        mode === 'update' && generation === 0 && initial[0]!.some((b) => b.name === 'RENT_MAINTENANCE');
      if (!recoveringMaintenance) await queue();
      writeFileSync(secret, JSON.stringify({ RENT_CONTROL_TOKEN: token }), { mode: 0o600 });
      for (const path of ['payment-worker/wrangler.toml', 'charge-generator/wrangler.jsonc']) {
        const config = readFileSync(path, 'utf8');
        const placeholder = '00000000-0000-0000-0000-000000000000';
        requireSafe(config.split(placeholder).length === 2);
        writeFileSync(path, config.replace(placeholder, id));
      }
      if (mode === 'activate') {
        requireSafe(generation === 0);
        for (const name of [consumer, owner]) publish(name, 'airtable', ['--var', 'RENT_MAINTENANCE:1']);
      } else if (initial[0]!.some((b) => b.name === 'RENT_SELECTOR')) {
        const state = await control();
        requireSafe(state.paused && state.active === 0 && state.generation === generation);
        requireSafe(state.backend === 'airtable' || state.backend === 'd1');
        if (state.backend === 'd1') requireSafe(state.dataset === id + ':' + env.RENT_MANIFEST);
        if (generation > 0) {
          const replace = env.REPLACE_RELEASE || undefined;
          if (replace) requireSafe(state.deployment === replace);
          await control({ action: 'reserve', generation, release, replace });
        }
      } else {
        requireSafe(generation === 0 && initial[1]!.some((b) => b.name === 'RENT_MAINTENANCE'));
      }
    }
    async function deploy(name: string) {
      publish(
        name,
        trial ? 'staging' : 'airtable',
        trial
          ? [
              '--var',
              'RENT_RELEASE:' + release,
              '--var',
              'RENT_MANIFEST:' + env.RENT_MANIFEST,
              '--var',
              'RENT_D1_ID:' + env.RENT_D1_ID,
              '--var',
              'RENT_BOT_URL:' + bot.origin,
              '--secrets-file',
              secret,
            ]
          : [],
      );
      const list = await bindings(name);
      requireSafe(list.some((b) => b.name === 'AIRTABLE_BASE_ID' && b.text === 'appzRYFa1yW5pQDEW'));
      if (trial) {
        requireSafe(list.some((b) => b.name === 'RENT_DB' && b.id === env.RENT_D1_ID));
        requireSafe(list.some((b) => b.name === 'RENT_SELECTOR'));
      }
    }
    await deploy(owner);
    await deploy(consumer);
    for (const url of [bot, generator]) requireSafe((await json(url.origin + '/health')).ok === true);
    if (trial) {
      const current = await control();
      const peer = await json(generator.origin + '/__rental', required('RENT_CONTROL_TOKEN'));
      requireSafe(current.paused && current.active === 0 && current.generation === generation);
      const identity = z
        .object({ selector: z.string().min(1), release: z.string(), version: z.string().uuid() })
        .parse(current.identity);
      requireSafe(identity.selector === peer.selector && peer.paused && peer.generation === generation);
      requireSafe(identity.release === release && peer.release === release);
      requireSafe(identity.version === (await version(owner)) && peer.version === (await version(consumer)));
      await queue();
      const result = await control({ action: generation === 0 ? 'init' : 'complete', generation });
      requireSafe(result.paused && result.release === release);
      console.log('Verified both staging releases. Admissions remain paused.');
    } else {
      const registration = await json(telegram + 'setWebhook', undefined, {
        url: bot.href,
        secret_token: required('STAGING_TELEGRAM_WEBHOOK_SECRET'),
        drop_pending_updates: false,
        allowed_updates: ['message', 'callback_query'],
      });
      requireSafe(registration.ok === true);
      await queue();
      console.log('Verified both Airtable Workers and the staging webhook.');
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function publish(name: string, environment: string, args: string[]) {
  console.log('Deploying', name, environment);
  execFileSync('./node_modules/.bin/wrangler', ['deploy', '--env', environment, ...args], {
    cwd: name === owner ? 'payment-worker' : 'charge-generator',
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      CI: 'true',
      CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
    },
    stdio: 'pipe',
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  deployStaging().catch(() => {
    console.error('Staging stopped. Inspect deployment state before retrying.');
    process.exitCode = 1;
  });
