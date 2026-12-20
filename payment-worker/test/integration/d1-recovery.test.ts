import { afterEach, expect, it, vi } from 'vitest';
import { generateCharges } from '../../../charge-generator/src/charges';
import { createD1Store } from '@rent/database-d1';
import { db, migrate, sql, today } from '../../../packages/database-d1/test/local';
import { seed } from '../../../packages/database-d1/test/seed';
import { localRental } from './local-rental';
import { useWalkthroughClock, walkthrough } from './portfolio-lifecycle-fixture';
import { PAYMENTS } from './helpers';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('C07 retains generated charges after Discord fails and a fresh rerun does not duplicate them', async () => {
  await migrate();
  await seed();
  const env = {
    AIRTABLE_TOKEN: 'unused',
    AIRTABLE_BASE_ID: 'unused',
    DISCORD_WEBHOOK_URL: 'https://discord.invalid/summary',
    rentalStore: () => createD1Store(db, today),
  };
  const delivery = vi.fn(async () => new Response(null, { status: 502 }));
  vi.stubGlobal('fetch', delivery);
  for (const attempt of [1, 2]) {
    await generateCharges(env, new Date('2026-12-15T00:00:00Z'));
    expect(await sql("SELECT COUNT(*) AS n FROM charges WHERE period='2027-01'").first('n')).toBe(3);
    expect(delivery).toHaveBeenCalledTimes(attempt);
    expect(delivery).toHaveBeenCalledWith(env.DISCORD_WEBHOOK_URL, expect.anything());
  }
});

it('M09 C08 a failed D1 write has no provider link, raw error, automatic retry or partial receipt', async () => {
  useWalkthroughClock();
  const journey = walkthrough(await localRental());
  await journey.say('/pay');
  await journey.tap('EX-R1 Resident 1');
  await journey.tap('2026-12');
  await journey.say('299.99');
  await journey.tap('Cash');
  await journey.tap('Today');
  const batch = vi.spyOn(db, 'batch').mockRejectedValueOnce(Error('private storage detail'));
  await journey.tap('Confirm');
  expect(batch).toHaveBeenCalledTimes(1);
  expect(journey.text()).toContain('Payment status uncertain');
  expect(journey.text()).not.toMatch(/private storage detail|airtable/i);
  expect(journey.buttons()).toBe('');
  await journey.replay();
  expect(batch).toHaveBeenCalledTimes(1);
  expect(journey.added(PAYMENTS)).toHaveLength(0);
  expect(await sql('SELECT COUNT(*) AS n FROM payments').first('n')).toBe(4);
});
