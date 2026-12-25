import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './rental-records';

const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
export function privateDirectory(path: string) {
  const dir = realpathSync(path);
  check(dir !== root && !dir.startsWith(root + '/') && dir === resolve(path), 'private directory');
  const stat = lstatSync(dir);
  check(
    stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(),
    'private directory',
  );
  return dir;
}

export function mainScript(url: string) {
  return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(url);
}
