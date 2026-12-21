import type { D1Database } from '@cloudflare/workers-types';
import { Miniflare } from 'miniflare';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDirectory } from './export-rental-data';
import { check } from './rental-snapshot';

export function localTarget(name: string) {
  check(/^rehearsal-[a-z0-9][a-z0-9-]{0,47}$/.test(name), 'unsafe target');
  return name;
}

// There is no option to accept a remote ID, URL, production credentials or an arbitrary existing D1.
export async function withRehearsal<T>(
  directory: string,
  name: string,
  create: boolean,
  run: (db: D1Database) => Promise<T>,
) {
  const path = join(privateDirectory(directory), localTarget(name));
  const marker = join(path, '.rental-rehearsal');
  if (!existsSync(path)) {
    check(create, 'missing target');
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(marker, name, { flag: 'wx', mode: 0o600 });
  }
  privateDirectory(path);
  check(
    readdirSync(path, { recursive: true, withFileTypes: true }).every((entry) => !entry.isSymbolicLink()),
    'target link',
  );
  check(readFileSync(marker, 'utf8') === name, 'target identity');
  check(
    readdirSync(path).every((x) => x === '.rental-rehearsal' || x === 'storage'),
    'unexpected target',
  );
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null); } }',
    d1Databases: { REHEARSAL: name },
    d1Persist: join(path, 'storage'),
  });
  try {
    return await run((await mf.getD1Database('REHEARSAL')) as unknown as D1Database);
  } finally {
    await mf.dispose();
  }
}
