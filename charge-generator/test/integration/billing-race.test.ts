import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../index';
import { db, insert, migrate, runManually, runScheduled, sql, stored } from './d1-billing';

const NOW = new Date(Date.UTC(2026, 11, 15));
const GREEN = 0x00c851;
const YELLOW = 0xffbb33;
const RED = 0xff4444;

type Embed = { color: number; fields: { name: string; value: string }[] };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  await migrate();
  await insert('tenancies', { id: 'recLease', label: 'Demo', monthly_cents: 90000 });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function stubDiscord(status: number) {
  const embeds: Embed[] = [];
  const unexpected: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === (env as Env).DISCORD_WEBHOOK_URL && req.method === 'POST') {
      embeds.push((await req.json<{ embeds: Embed[] }>()).embeds[0]!);
      return new Response(null, { status });
    }
    unexpected.push(req.method + ' ' + req.url);
    return new Response(null, { status: 400 });
  });
  return { embeds, unexpected };
}

function holdSavesUntilBothRunsHaveRead() {
  const batch = db.batch.bind(db);
  const billsBeforeSave: number[] = [];
  let release!: () => void;
  const bothReady = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(db, 'batch').mockImplementation(async (statements) => {
    billsBeforeSave.push((await stored('charges')).length);
    if (billsBeforeSave.length === 2) release();
    const timer = setTimeout(release, 1000);
    await bothReady;
    clearTimeout(timer);
    return batch(statements);
  });
  return billsBeforeSave;
}

const fieldNames = (embed: Embed | undefined) => embed?.fields.map((field) => field.name);

const january = {
  tenancy_id: 'recLease',
  label: 'Demo 2027-01 Rent',
  kind: 'Rent',
  period: '2027-01',
  due_date: '2027-01-01',
  amount_cents: 90000,
  paid_cents: 0,
};

it('C07 B02 keeps one January rent after Discord fails and an operator reruns the job', async () => {
  const discord = stubDiscord(502);
  const saves = vi.spyOn(db, 'batch');

  await runScheduled(NOW);
  const issued = await stored('charges');
  expect(issued).toEqual([expect.objectContaining(january)]);

  expect((await runManually(NOW)).status).toBe(200);
  expect(await stored('charges')).toEqual(issued);
  expect(saves).toHaveBeenCalledTimes(1);
  expect(discord.unexpected).toEqual([]);
  expect(discord.embeds.map((embed) => embed.color)).toEqual([GREEN, YELLOW]);
  expect(discord.embeds.map(fieldNames)).toEqual([
    ['✅ Created (1)', '⏭ Already existed (0)'],
    ['✅ Created (0)', '⏭ Already existed (1)'],
  ]);
});

describe('C03 concurrent cron and manual generation', () => {
  async function overlap() {
    const discord = stubDiscord(204);
    const billsBeforeSave = holdSavesUntilBothRunsHaveRead();
    const [, response] = await Promise.all([runScheduled(NOW), runManually(NOW)]);
    return { discord, billsBeforeSave, response };
  }

  it('runs both handlers from the same empty bill list and tells the operator which run lost', async () => {
    const { discord, billsBeforeSave, response } = await overlap();
    expect(billsBeforeSave).toEqual([0, 0]);
    expect(response.status).toBe(200);
    expect(discord.unexpected).toEqual([]);
    expect(discord.embeds).toHaveLength(2);
    const [bill] = await stored('charges');
    const winner = discord.embeds.find((embed) => embed.color === GREEN);
    const loser = discord.embeds.find((embed) => embed.color === RED);
    expect(fieldNames(winner)).toEqual(['✅ Created (1)', '⏭ Already existed (0)']);
    expect(winner?.fields[0]?.value).toBe(`tenancy recLease → charge ${bill?.id} due 2027-01-01`);
    expect(fieldNames(loser)).toEqual(['✅ Created (0)', '⏭ Already existed (0)', '❌ Errors (1)']);
    expect(loser?.fields[2]?.value).toBe('tenancy recLease: Database create failed');
    expect(JSON.stringify(discord.embeds)).not.toContain('Demo');
  });

  it('overlapping runs issue just one bill', async () => {
    const { billsBeforeSave } = await overlap();
    expect(billsBeforeSave).toEqual([0, 0]);
    expect(await stored('charges')).toEqual([expect.objectContaining(january)]);
  });

  it('the unique rent period keeps one bill even if the tenancy revision misses the first save', async () => {
    await sql('DROP TRIGGER charges_insert').run();
    const { discord, billsBeforeSave } = await overlap();
    expect(billsBeforeSave).toEqual([0, 0]);
    expect(await stored('charges')).toEqual([expect.objectContaining(january)]);
    expect(discord.embeds.map((embed) => embed.color).sort()).toEqual([GREEN, RED].sort());
  });
});
