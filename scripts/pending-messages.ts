import {
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  openSync,
  fsyncSync,
  closeSync,
} from 'node:fs';
import { join } from 'node:path';
import { check, digest } from './rental-snapshot';
import { privateDirectory } from './export-rental-data';
import { checkpoint, restoreCheckpoint } from './recover-live';
type Update = { update_id: number };
function held(path: string, bot: string, key: Buffer, id: number) {
  const saved = restoreCheckpoint<{ bot: string; item: Update }>(readFileSync(path, 'utf8'), key);
  check(saved.bot === bot && saved.item.update_id === id, 'unexpected held message');
  return saved.item;
}
export function holdMessage<T extends Update>(directory: string, bot: string, key: Buffer, item: T) {
  const id = item.update_id;
  check(bot && Number.isSafeInteger(id) && id >= 0, 'invalid update');
  const file = join(privateDirectory(directory), id + '.enc');
  if (!existsSync(file))
    writeFileSync(file, checkpoint({ bot, item }, key), { mode: 0o600, flag: 'wx', flush: true });
  check(digest(held(file, bot, key, id)) === digest(item), 'changed delivery');
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function readHeld(directory: string, bot: string, key: Buffer) {
  return readdirSync(privateDirectory(directory))
    .map((file) => {
      check(/^\d+\.enc$/.test(file), 'unexpected queue file');
      return held(join(directory, file), bot, key, Number(file.split('.')[0]));
    })
    .sort((a, b) => a.update_id - b.update_id);
}

export async function drainPending<T extends { update_id: number }>(
  receive: (offset?: number) => Promise<T[]>,
  hold: (item: T) => Promise<void>,
) {
  let offset: number | undefined;
  while (true) {
    const page = await receive(offset);
    if (!Array.isArray(page)) throw Error('Invalid update page');
    if (!page.length) return;
    for (const item of page) {
      const id = item.update_id;
      if (!Number.isSafeInteger(id) || id < (offset ?? 0) || !Number.isSafeInteger(id + 1))
        throw Error('Unexpected update order');
      await hold(item);
      offset = id + 1;
    }
  }
}
