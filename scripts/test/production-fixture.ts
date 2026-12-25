import { names, digest, normalize } from '../rental-records';
import { day, rentals, stamp } from './rental-fixtures';
import { generateKeyPairSync, sign } from 'node:crypto';

export const release = 'a'.repeat(40);
export const target = {
  account: 'b'.repeat(32),
  database: '12345678-1234-4123-8123-123456789abc',
  name: 'rent-production-test',
  release,
};
export const { privateKey, publicKey } = generateKeyPairSync('ed25519');
export function approval<T extends object>(run: T) {
  return { run, signature: sign(null, Buffer.from(digest(run)), privateKey).toString('base64') };
}
export async function input() {
  const records = rentals();
  const entries = normalize(records, day);
  const inventory = Object.fromEntries(names.map((n) => [n, records[n].map((r) => r.id)]));
  const data = {
    source: 'example-records',
    capturedAt: stamp.toISOString(),
    entries,
    inventory,
    exceptions: [] as string[],
  };
  const run = {
    ...target,
    runId: 'de226616-1234-4123-8123-123456789abc',
    day,
    capturedAt: data.capturedAt,
    schema: 2,
    source: data.source,
    manifest: digest(data),
  };
  return {
    data,
    destination: { account: target.account, database: target.database, name: target.name, bindings: 0 },
    approval: approval(run),
    target: { ...target, source: run.source, publicKey },
    now: stamp,
  };
}

export function archiveConfig(f: Awaited<ReturnType<typeof input>>) {
  return {
    ARCHIVE_URL: 'https://archive.invalid/append',
    ARCHIVE_TOKEN: 't'.repeat(42),
    ARCHIVE_KEY: 'ab'.repeat(32),
    PRODUCTION_RELEASE: release,
    PRODUCTION_DATABASE: target.database,
    PRODUCTION_ACCOUNT: target.account,
    PRODUCTION_MANIFEST: digest(f.data),
  };
}
