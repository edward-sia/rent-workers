import { resolve } from 'node:path';
import { z } from 'zod';
import { mainScript, reportFailure } from './export-rental-data';
import { check } from './rental-snapshot';

type WorkerStatus = { name: string; version: string; closed: boolean; active: number };
export const names = ['payment-bot', 'charge-generator'] as const;
export function guardRelease(pair: WorkerStatus[], expected: string[], pending: number) {
  if (
    pair.length !== 2 ||
    expected.length !== 2 ||
    new Set(expected).size !== 2 ||
    pending !== 0 ||
    pair.some(
      ({ name, version, active, closed }, i) =>
        name !== names[i] ||
        closed !== true ||
        active !== 0 ||
        version !== expected[i] ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(version),
    )
  )
    throw Error('Production release blocked');
  return true;
}

export function guardLegacy(bindings: string[][], hold: string) {
  check(
    !hold &&
      bindings.length === 2 &&
      bindings.every(
        (keys) =>
          keys.includes('AIRTABLE_BASE_ID') &&
          keys.includes('AIRTABLE_TOKEN') &&
          !keys.some(
            (k) =>
              k.startsWith('PRODUCTION_') ||
              ['RENT_DB', 'RENT_SELECTOR', 'RENT_MAINTENANCE', 'APP_VERSION'].includes(k),
          ),
      ),
    'protected production',
  );
  return true;
}
async function preflight() {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: token,
    PRODUCTION_MAINTENANCE: hold,
  } = process.env;
  check(account && /^[a-f0-9]{32}$/.test(account) && token && !hold, 'hold');
  const bindings = await Promise.all(
    names.map(async (name) => {
      const response = await fetch(
        'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/scripts/' + name + '/settings',
        {
          headers: { Authorization: 'Bearer ' + token },
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        },
      );
      check(response.ok, 'Worker settings');
      const settings = z
        .object({
          success: z.literal(true),
          result: z.object({ bindings: z.array(z.object({ name: z.string() })) }),
        })
        .parse(await response.json());
      return settings.result.bindings.map((b) => b.name);
    }),
  );
  guardLegacy(bindings, hold ?? '');
}
if (mainScript(import.meta.url)) preflight().catch(reportFailure);

export const specification = z
  .object({
    account: z.string().regex(/^[a-f0-9]{32}$/),
    release: z.string().regex(/^[a-f0-9]{40}$/),
    database: z.string().uuid(),
    name: z.string().regex(/^rent-production-[a-z0-9-]+$/),
    manifest: z.string().regex(/^[a-f0-9]{64}$/),
    webhook: z.string().regex(/^https:\/\/payment-bot\.[a-z0-9-]+\.workers\.dev\/$/),
    username: z.string().regex(/^[a-zA-Z0-9_]{5,32}$/),
    portfolio: z.boolean(),
  })
  .strict();
export const journalSpec = specification.extend({
  backup: z.string().regex(/^[a-f0-9]{64}$/),
  importRelease: z.string().regex(/^[a-f0-9]{40}$/),
});
export function closedConfigs(
  mode: 'd1' | 'airtable' | 'closed' | 'journal',
  spec: z.infer<typeof specification> | z.infer<typeof journalSpec>,
) {
  const journal = mode === 'journal' ? journalSpec.parse(spec) : undefined;
  const { account, release, database, name, manifest, username, portfolio, webhook } =
    journal ?? specification.parse(spec);
  check(['d1', 'airtable', 'closed', 'journal'].includes(mode), 'mode');
  const d1 = mode === 'd1' || mode === 'journal';
  const source = 'app6He8xRaUzNBTDl';
  const vars = {
    PRODUCTION_ACCOUNT: account,
    PRODUCTION_RELEASE: release,
    PRODUCTION_MANIFEST: manifest,
    PRODUCTION_DATABASE: d1 ? database : source,
    ...(journal
      ? { PRODUCTION_BACKUP: journal.backup, PRODUCTION_IMPORT_RELEASE: journal.importRelease }
      : {}),
    ...(mode === 'closed' ? { PRODUCTION_FENCED: '1' } : {}),
    ...(mode === 'airtable' ? { AIRTABLE_BASE_ID: source } : {}),
  };
  return configs(
    mode,
    account,
    vars,
    { PRODUCTION_WEBHOOK: webhook, TELEGRAM_BOT_USERNAME: username, PORTFOLIO_ENABLED: String(portfolio) },
    d1 ? [{ binding: 'PRODUCTION_DB', database_name: name, database_id: database }] : [],
  );
}
export function fenceConfigs(account: string, release: string) {
  return configs(
    'closed',
    account,
    { PRODUCTION_ACCOUNT: account, PRODUCTION_RELEASE: release, PRODUCTION_FENCED: '1' },
    {},
    [],
  );
}
function configs<T extends Record<string, string>>(
  mode: string,
  account: string,
  vars: Record<string, string>,
  botVars: T,
  databases: { binding: string; database_name: string; database_id: string }[],
) {
  const common = {
    account_id: account,
    compatibility_date: '2026-04-26',
    compatibility_flags: ['nodejs_compat'],
    version_metadata: { binding: 'APP_VERSION' },
    observability: { enabled: true },
    d1_databases: databases,
  };
  const gate = { name: 'PRODUCTION_GATE', class_name: 'ProductionGate' };
  const main = (dir: string) => resolve(dir, 'src', 'production-' + mode + '.ts');
  return [
    {
      ...common,
      name: names[0],
      main: main('payment-worker'),
      vars: {
        ...vars,
        ...botVars,
      },
      services: [{ binding: 'PRODUCTION_GENERATOR', service: names[1] }],
      kv_namespaces: [{ binding: 'SESSION_KV', id: '220ffe76ec364d6eaf8726ed01e6495b' }],
      durable_objects: { bindings: [{ name: 'CONFIRM_LOCK', class_name: 'ConfirmLock' }, gate] },
      migrations: [
        { tag: 'v1', new_sqlite_classes: ['ConfirmLock'] },
        { tag: 'v2', new_sqlite_classes: ['ProductionGate'] },
      ],
    },
    {
      ...common,
      name: names[1],
      main: main('charge-generator'),
      vars,
      durable_objects: { bindings: [{ ...gate, script_name: names[0] }] },
      triggers: { crons: mode === 'closed' ? [] : ['0 0 15 * *'] },
    },
  ] as const;
}
