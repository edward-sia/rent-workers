import { it, expect } from 'vitest';
import { drainPending } from '../pending-messages';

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
