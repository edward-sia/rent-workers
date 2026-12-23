import { mkdtempSync, rmSync, realpathSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { it, expect } from 'vitest';
import { holdMessage, drainPending, readHeld } from '../pending-messages';

it('preserves pending messages before advancing the offset, including a stale confirm and a repeated delivery', async () => {
  const queue = [
    { update_id: 41, message: { text: '/pay' } },
    { update_id: 42, callback_query: { data: 'g1:confirm:yes:old' } },
    { update_id: 43, message: { text: '1.01' } },
  ];
  const saved = new Map<number, unknown>();
  const calls: number[] = [];
  let fail = true;
  const receive = async (offset?: number) => {
    calls.push(offset ?? 0);
    if (offset !== undefined)
      for (const item of queue.filter((x) => x.update_id < offset))
        expect(saved.get(item.update_id)).toEqual(item);
    return queue.filter((x) => x.update_id >= (offset ?? 0)).slice(0, 2);
  };
  const hold = async (item: (typeof queue)[number]) => {
    if (fail && item.update_id === 42) throw Error('storage unavailable');
    if (saved.has(item.update_id)) expect(saved.get(item.update_id)).toEqual(item);
    saved.set(item.update_id, item);
  };
  await expect(drainPending(receive, hold)).rejects.toThrow('storage unavailable');
  expect(calls).toEqual([0]);
  fail = false;
  await drainPending(receive, hold);
  expect(calls).toEqual([0, 0, 43, 44]);
  expect([...saved.values()]).toEqual(queue);
});
it('does not advance beyond unordered or malformed input', async () => {
  for (const ids of [[5, 4], [5, 5], [-1], [2.5]]) {
    let calls = 0;
    await expect(
      drainPending(
        async () => (++calls === 1 ? ids.map((update_id) => ({ update_id })) : []),
        async () => {},
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

it('recovers held updates after a failed acknowledgement, with no automatic financial dispatch', async () => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'held-'));
  const key = randomBytes(32);
  const queue = [
    { update_id: 62, callback_query: { data: 'g9:confirm:yes:stale' } },
    { update_id: 63, message: { text: 'partial rent' } },
    { update_id: 64, message: { text: '/pay' } },
  ];
  let offset = 0,
    fail = true;
  const pull = async (next?: number) => {
    if (next !== undefined) {
      if (fail) {
        fail = false;
        throw Error('offset lost');
      }
      expect(readHeld(folder, 'bot', key)).toEqual(queue.slice(0, next - 62));
      offset = next;
    }
    return queue.filter((item) => item.update_id >= offset).slice(0, 2);
  };
  const drain = () => drainPending(pull, async (item) => holdMessage(folder, 'bot', key, item));
  try {
    await expect(drain()).rejects.toThrow('offset lost');
    expect(offset).toBe(0);
    expect(readHeld(folder, 'bot', key)).toEqual(queue.slice(0, 2));
    await drain();
    expect(readHeld(folder, 'bot', key)).toEqual(queue);
    expect(offset).toBe(65);
    expect(() => holdMessage(folder, 'bot', key, { update_id: 62, message: { text: 'changed' } })).toThrow();
    expect(() => readHeld(folder, 'another', key)).toThrow();
    expect(() => readHeld(folder, 'bot', randomBytes(32))).toThrow();
    expect(readFileSync(join(folder, '62.enc'), 'utf8')).not.toContain('confirm');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
