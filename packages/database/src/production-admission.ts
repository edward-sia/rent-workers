import {
  authorised,
  verifyDataset,
  type Admission,
  type Backend,
  type Command,
  type Role,
  type Status,
} from './selection';

export type ProductionMode = Backend | 'journal';
export type Production = {
  PRODUCTION_BACKUP?: string;
  PRODUCTION_IMPORT_RELEASE?: string;
  PRODUCTION_GATE: DurableObjectNamespace;
  PRODUCTION_RELEASE: string;
  PRODUCTION_CONTROL: string;
  PRODUCTION_ACCOUNT: string;
  PRODUCTION_DATABASE: string;
  PRODUCTION_MANIFEST: string;
  PRODUCTION_DB?: D1Database;
  APP_VERSION: { id: string };
  AIRTABLE_BASE_ID?: string;
  AIRTABLE_TOKEN?: string;
  RENT_CHANGES_TABLE_ID?: string;
  RUN_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
};
export type FixedRelease = {
  journal?: boolean;
  backend: Backend;
  version: string;
  versions?: Record<Role, string>;
};
export const maintenance = '/__maintenance';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function operator(request: Request, env: Production) {
  return authorised(request, { RENT_CONTROL_TOKEN: env.PRODUCTION_CONTROL });
}

export function production(env: Production, mode: ProductionMode) {
  const journal = mode === 'journal';
  const backend = journal ? 'd1' : mode;
  const backup = journal ? env.PRODUCTION_BACKUP : undefined;
  const imported = journal ? env.PRODUCTION_IMPORT_RELEASE : env.PRODUCTION_RELEASE;
  if (
    journal &&
    (!/^[a-f0-9]{64}$/.test(backup ?? '') ||
      !/^[a-f0-9]{40}$/.test(imported ?? '') ||
      Object.keys(env).some((k) => k.startsWith('ARCHIVE_')))
  )
    throw Error('Invalid journal configuration');
  const {
    PRODUCTION_ACCOUNT: account,
    PRODUCTION_DATABASE: database,
    PRODUCTION_RELEASE: release,
    PRODUCTION_MANIFEST: manifest,
    PRODUCTION_CONTROL: key,
    PRODUCTION_GATE: gate,
    APP_VERSION: versionInfo,
    PRODUCTION_DB: db,
  } = env;
  const version = versionInfo?.id;
  if (
    !gate ||
    !key ||
    key.length < 32 ||
    key === env.RUN_TOKEN ||
    key === env.TELEGRAM_WEBHOOK_SECRET ||
    Object.keys(env).some((k) => k.startsWith('RENT_') && k !== 'RENT_CHANGES_TABLE_ID') ||
    !uuid.test(version) ||
    !/^[a-f0-9]{40}$/.test(release) ||
    !/^[a-f0-9]{32}$/.test(account) ||
    !/^[a-f0-9]{64}$/.test(manifest) ||
    (backend === 'd1'
      ? !db || !uuid.test(database) || env.AIRTABLE_TOKEN || env.AIRTABLE_BASE_ID
      : db ||
        !/^tbl[A-Za-z0-9]{14}$/.test(env.RENT_CHANGES_TABLE_ID ?? '') ||
        !env.AIRTABLE_TOKEN ||
        database !== 'app6He8xRaUzNBTDl' ||
        env.AIRTABLE_BASE_ID !== database)
  )
    throw Error('Unexpected production bindings');
  const id = gate.idFromName('production');
  const rentChanges = backend === 'airtable' ? env.RENT_CHANGES_TABLE_ID : null;
  const identity = {
    account,
    database,
    release,
    manifest,
    backend,
    gate: id.toString(),
    version,
    rentChanges,
    recovery: mode,
    ...(journal ? { backup, imported } : {}),
  };
  const verify: Admission['verify'] = (reads) =>
    verifyDataset({ RENT_DB: db!, RENT_MANIFEST: manifest }, reads, {
      account,
      database,
      release: imported!,
      backup,
    });
  async function command(input: Command, versions?: Record<Role, string>) {
    const owner = gate.get(id) as unknown as {
      command(input: Command, fixed: FixedRelease): Promise<Status | null>;
    };
    const result = await owner.command(
      { ...input, dataset: [account, database, manifest, rentChanges, mode, backup, imported].join(':') },
      { backend, version, versions, journal },
    );
    if (!result) throw Error('Production closed');
    return result;
  }
  return { identity, command, verify, fixed: backend, release, journal };
}
