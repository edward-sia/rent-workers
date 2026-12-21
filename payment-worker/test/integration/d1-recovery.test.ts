import { afterEach, expect, it, vi } from 'vitest';
import { generateCharges } from '../../../charge-generator/src/charges';
import { createD1Store } from '@rent/database-d1';
import { db, migrate, sql, today } from '../../../packages/database-d1/test/local';
import { seed } from '../../../packages/database-d1/test/seed';
import { localRental } from './local-rental';
import { useWalkthroughClock, walkthrough } from './portfolio-lifecycle-fixture';
import { matchingTenantPrompt } from '../../src/movein-view';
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

it.each([true, false])(
  'C06 reports the verified generation outcome after a lost response (committed %s)',
  async (committed) => {
    await migrate();
    await seed();
    const commit = db.batch.bind(db);
    const attempts = vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
      if (committed) await commit(statements);
      throw Error('private storage detail');
    });
    const env = {
      AIRTABLE_TOKEN: 'unused',
      AIRTABLE_BASE_ID: 'unused',
      DISCORD_WEBHOOK_URL: 'https://discord.invalid/summary',
      rentalStore: () => createD1Store(db, today),
    };
    const messages: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      messages.push(String(init.body));
      return new Response(null, { status: 204 });
    });
    await generateCharges(env, new Date('2026-12-15T00:00:00Z'));
    expect(attempts).toHaveBeenCalledTimes(1);
    const bills = (await sql("SELECT id FROM charges WHERE period='2027-01'").all<{ id: string }>()).results;
    expect(bills).toHaveLength(committed ? 3 : 0);
    expect(messages[0]).not.toContain('private storage detail');
    if (committed) {
      expect(messages[0]).toContain('Created (3)');
      for (const bill of bills) expect(messages[0]).toContain(bill.id);
      await generateCharges(env, new Date('2026-12-15T00:00:00Z'));
      expect(messages[1]).toContain('Already existed (3)');
      expect(attempts).toHaveBeenCalledTimes(1);
    } else {
      expect(messages[0]).toContain('uncertain');
    }
  },
);

it('M09 identifies each tenant next to its matching numbered choice', async () => {
  const t = walkthrough(await localRental());
  const prompt = matchingTenantPrompt(t.env, 'Demo', ['recOne', 'recTwo'], 0)!;
  expect(prompt.text).toContain('Tenant 1 · recOne');
  expect(prompt.text).toContain('Tenant 2 · recTwo');
});

it.each(['portfolio', 'movein', 'moveout'])(
  'M09 %s recovers without provider links or instructions to finish partial writes',
  async (flow) => {
    useWalkthroughClock();
    const t = walkthrough(await localRental());
    if (flow === 'portfolio') {
      await t.say('/portfolio');
      await t.tap('Add property');
      await t.say('Demo');
      await t.tap('By room');
    } else if (flow === 'movein') {
      await sql(
        "INSERT INTO rooms(id,code,status,default_cents,property_id) VALUES('recTest','TEST','Vacant',90000,'recHouse')",
      ).run();
      await t.sync();
      await t.say('/movein');
      await t.tap('TEST');
      await t.say('New renter');
      await t.tap('Skip');
      await t.tap('Use $900');
      await t.tap('Today');
      await t.tap('Regular monthly');
      await t.tap('No bond');
    } else {
      await t.say('/moveout');
      await t.tap('Resident 1');
      await t.tap('Today');
    }
    const batch = vi.spyOn(db, 'batch').mockRejectedValueOnce(Error('private storage detail'));
    await t.tap(flow === 'portfolio' ? 'Save property' : 'Confirm');
    expect(batch).toHaveBeenCalledTimes(1);
    expect(t.text()).toMatch(/status uncertain/i);
    expect(t.text()).not.toMatch(/Airtable|private storage detail|Earlier saves|Still to do/i);
  },
);
