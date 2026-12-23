export type ArchiveConfig = {
  ARCHIVE_URL: string;
  ARCHIVE_TOKEN: string;
  ARCHIVE_KEY: string;
  PRODUCTION_ACCOUNT: string;
  PRODUCTION_DATABASE: string;
  PRODUCTION_RELEASE: string;
  PRODUCTION_MANIFEST: string;
};
type Transport = (url: string, init: RequestInit) => Promise<Response>;
type Envelope = {
  scope: string;
  attempt: string;
  previous: number;
  next: number;
  action: 'reserve' | 'commit' | 'check';
  body: string;
};
const utf8 = new TextEncoder();
export async function archiveScope(config: ArchiveConfig) {
  const {
    ARCHIVE_KEY: key,
    PRODUCTION_ACCOUNT: account,
    PRODUCTION_DATABASE: database,
    PRODUCTION_RELEASE: release,
    PRODUCTION_MANIFEST: manifest,
  } = config;
  if (!/^[a-f0-9]{64}$/.test(key) || !manifest || !account || !database || !release)
    throw Error('Incomplete archive identity');
  const hash = await crypto.subtle.digest(
    'SHA-256',
    utf8.encode(JSON.stringify([account, database, manifest, release, config.ARCHIVE_URL, key])),
  );
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}
async function seal(key: string, value: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const secret = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(key.match(/../g)!, (s) => parseInt(s, 16)),
    'AES-GCM',
    false,
    ['encrypt'],
  );
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, secret, utf8.encode(JSON.stringify(value))),
  );
  const bytes = new Uint8Array(12 + encrypted.length);
  bytes.set(iv);
  bytes.set(encrypted.slice(-16), 12);
  bytes.set(encrypted.subarray(0, -16), 28);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

export class ArchiveUnavailable extends Error {}
export type RecoveryArchive = ReturnType<typeof archiveClient>;
export function archiveClient(config: ArchiveConfig, send: Transport = fetch) {
  const { ARCHIVE_URL: url, ARCHIVE_TOKEN: token, ARCHIVE_KEY: key } = config;
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !token ||
    token.length < 32 ||
    token === key ||
    !key
  )
    throw Error('Invalid recovery settings');
  const head = async (db: D1Database) => {
    const sequence = await db
      .prepare('SELECT coalesce(max(sequence),0) n FROM recovery_changes')
      .first<number>('n');
    if (sequence === null || !Number.isSafeInteger(sequence)) throw new ArchiveUnavailable();
    return sequence;
  };
  async function post(
    action: Envelope['action'],
    attempt: string,
    previous: number,
    operation?: string,
    changes: unknown[] = [],
  ) {
    const scope = await archiveScope(config);
    const next = previous + changes.length;
    const fields = { scope, action, attempt, previous, next };
    const body = action === 'check' ? '' : await seal(key, { ...fields, operation, changes });
    const response = await send(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(4500),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, body }),
    });
    if (!response.ok) throw new ArchiveUnavailable();
    const receipt = (await response.json()) as typeof fields;
    if (
      receipt.attempt !== attempt ||
      receipt.action !== action ||
      receipt.scope !== scope ||
      receipt.next !== next ||
      receipt.previous !== previous
    )
      throw new ArchiveUnavailable();
    return scope;
  }
  return {
    async check(db: D1Database) {
      return post('check', crypto.randomUUID(), await head(db));
    },
    async reserve(db: D1Database, operation: string) {
      const attempt = crypto.randomUUID();
      const previous = await head(db);
      await post('reserve', attempt, previous, operation);
      return {
        previous,
        async complete(rows: unknown[]) {
          const changes = rows.map((row, i) => {
            const e = row as {
              sequence: number;
              operation: string;
              entity: string;
              record_id: string;
              prior: string | null;
              current: string;
            };
            if (e.sequence !== previous + i + 1 || e.operation !== operation) throw new ArchiveUnavailable();
            return {
              sequence: e.sequence,
              operation,
              table: e.entity,
              record_id: e.record_id,
              prior: e.prior === null ? null : JSON.parse(e.prior),
              current: JSON.parse(e.current),
            };
          });
          await post('commit', attempt, previous, operation, changes);
        },
      };
    },
  };
}
