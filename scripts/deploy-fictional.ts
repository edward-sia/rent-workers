import { z } from 'zod';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const placeholder = '11111111-1111-4111-8111-111111111111';
export function fixtureConfig(source: string, id: string) {
  assert.equal(
    createHash('sha256').update(id).digest('hex'),
    '21b95bad685ffac88807b9a741ed02581a7d0dd4cc68b9fb9ba61600334d63e7',
  );
  assert.equal(source.split(placeholder).length, 2);
  return source.replace(placeholder, id);
}

function required(key: string) {
  const value = process.env[key];
  assert(value);
  return value;
}

async function json(url: string, token?: string) {
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  assert(res.ok);
  return z.record(z.unknown()).parse(await res.json());
}

export async function deploy() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    required('GITHUB_SHA'),
  );
  const id = required('RENT_D1_ID');
  const bot = new URL(required('STAGING_PAYMENT_BOT_URL')).href;
  const billing = new URL(required('STAGING_CHARGE_GENERATOR_URL')).href;
  assert.match(bot, /^https:\/\/payment-bot-staging\.[a-z0-9-]+\.workers\.dev\/$/);
  assert.equal(billing, bot.replace('payment-bot-staging', 'charge-generator-staging'));
  const telegram = 'https://api.telegram.org/bot' + required('STAGING_TELEGRAM_BOT_TOKEN') + '/';
  const queue = async () => {
    const info = await json(telegram + 'getWebhookInfo');
    const webhook = z.object({ url: z.string(), pending_update_count: z.literal(0) }).parse(info.result);
    assert(info.ok === true && new URL(webhook.url).href === bot);
  };
  z.object({ username: z.literal('ChwqueudciBot') }).parse((await json(telegram + 'getMe')).result);
  await queue();

  const account = required('CLOUDFLARE_ACCOUNT_ID'),
    token = required('CLOUDFLARE_API_TOKEN');
  const pair = [
    { cwd: 'payment-worker', file: 'wrangler.toml', service: 'payment-bot', url: bot },
    { cwd: 'charge-generator', file: 'wrangler.jsonc', service: 'charge-generator', url: billing },
  ];
  for (const { cwd, file } of pair) {
    const path = cwd + '/' + file;
    writeFileSync(path, fixtureConfig(readFileSync(path, 'utf8'), id));
  }
  for (const { cwd, service, url } of pair) {
    const name = service + '-staging';
    console.log('Publishing', name);
    execFileSync('./node_modules/.bin/wrangler', ['deploy', '--env', 'fictional', '--name', name], {
      cwd,
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CI: 'true',
        CLOUDFLARE_ACCOUNT_ID: account,
        CLOUDFLARE_API_TOKEN: token,
      },
    });
    const api = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/scripts/' + name;
    const { bindings } = z
      .object({ bindings: z.array(z.object({ name: z.string(), id: z.string().optional() })) })
      .parse((await json(api + '/settings', token)).result);
    assert(bindings.some((b) => b.name === 'RENT_DB' && b.id === id));
    const version = z.object({ version_id: z.string().uuid(), percentage: z.literal(100) });
    const deployments = z
      .object({ deployments: z.array(z.unknown()).nonempty() })
      .parse((await json(api + '/deployments', token)).result);
    const { versions } = z.object({ versions: z.tuple([version]) }).parse(deployments.deployments[0]);
    for (let attempt = 0; ; attempt++) {
      try {
        const live = await json(url + 'health');
        assert(
          live.ok === true &&
            live.fictional === true &&
            live.service === service &&
            live.backend === 'd1' &&
            live.version === versions[0].version_id,
        );
        break;
      } catch {
        if (attempt === 9) throw Error('Health verification failed');
        await delay(3000);
      }
    }
    console.log('Verified fictional D1 on', name);
  }
  await queue();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  deploy().catch(() => {
    console.error('Staging deployment stopped. Check the pair and queue before retrying.');
    process.exitCode = 1;
  });
