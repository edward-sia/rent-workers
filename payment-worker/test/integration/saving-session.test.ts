import { env, fetchMock } from 'cloudflare:test';
import { fixture } from '@rent/database/fictional';
import staging from '../../src/fictional';
import { tagButton } from '../../src/session';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OP_ID,
  TELEGRAM_ORIGIN,
  USER_ID,
  buttonData,
  callbackUpdate,
  messageUpdate,
  parseBody,
  stubTelegram,
  testEnv,
} from './helpers';
import { db, insert, migrate, readSession, seal, seedSession, snapshot, telegramUpdate } from './d1-bot';

// Nothing may move a session out of `saving` except the save itself. A button from an earlier
// screen that could do so would let a second Confirm write the same operation again.
// When you add a button, add its callback data to BUTTONS.

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

const SESSION = {
  tenancyId: 'recT1', tenancyLabel: '6B-R6 Sun Peng', opId: OP_ID, step: 'saving',
};
const SAVING = [
  {
    flow: 'pay',
    session: {
      ...SESSION, flow: 'pay', tenantId: 'recN1', tenantName: 'Sun Peng',
      chargeId: 'recC1', chargeLabel: '6B Sun Peng 2026-05 Rent', chargeBalance: 1650,
      amount: 1650, method: 'Cash', date: '2026-05-01',
    },
  },
  {
    flow: 'movein',
    session: {
      flow: 'movein', step: 'saving', opId: OP_ID, roomId: 'recR2', roomCode: '6B-R7', roomOccupied: false,
      defaultRent: 1500, tenantName: 'New Renter', monthlyRent: 1500, startDate: '2027-01-01',
      firstOption: 'regular', firstAmount: 1500, bond: 1500,
    },
  },
  {
    flow: 'moveout',
    session: {
      ...SESSION, flow: 'moveout', startDate: '2026-01-01', roomId: 'recR1', roomCode: '6B-R6',
      endDate: '2026-11-30',
    },
  },
];

// Every button the bot sends, except the two that start a new operation on purpose:
// `/pay`'s tenant list (`tenancy:`) and `/movein`'s room list (`mi:r:`).
const BUTTONS = [
  'pf:0123456789ab:0', 'mi:matches:0', 'mi:matches:1', 'mi:tenant:id:recOne',
  'charge:recC1', 'full:recC1:1650', 'method:Cash', 'method:Bank Transfer', 'date:2026-05-01', 'date:manual', 'back:pay',
  `confirm:yes:${OP_ID}`, 'confirm:no',
  'mi:tenant:existing', 'mi:tenant:new', 'mi:notes:skip', 'mi:rent:default', 'mi:s:today', 'mi:s:next1',
  'mi:s:manual', 'mi:f:regular', 'mi:f:part', 'mi:amt:suggested', 'mi:bond:suggested', 'mi:bond:none',
  `mi:confirm:${OP_ID}`, 'mi:cancel', `mi:cancel:${OP_ID}`,
  'mo:t:recT1', 'mo:d:today', 'mo:d:eom', 'mo:d:manual', `mo:confirm:${OP_ID}`, 'mo:cancel', `mo:cancel:${OP_ID}`,
];
const TEXTS = ['1650', '2026-05-01', 'Sun Peng'];

async function seedRentals(): Promise<void> {
  await insert('properties', { id: 'recH1', name: '6B House', mode: 'By room' });
  await insert(
    'rooms',
    { id: 'recR1', property_id: 'recH1', code: '6B-R6', default_cents: 165_000, status: 'Occupied' },
    { id: 'recR2', property_id: 'recH1', code: '6B-R7', default_cents: 150_000, status: 'Vacant' },
  );
  await insert('tenants', { id: 'recN1', name: 'Sun Peng' });
  await insert('tenancies', {
    id: 'recT1', label: '6B-R6 Sun Peng', room_id: 'recR1', tenant_id: 'recN1', start_date: '2026-01-01', due_day: 1,
  });
  await insert('charges', {
    id: 'recC1', tenancy_id: 'recT1', label: '6B Sun Peng 2026-05 Rent', kind: 'Rent',
    period: '2026-05', due_date: '2026-05-01', amount_cents: 165_000,
  });
}

let replies: any[] | null = null;

async function expectUntouched(session: object, update: object): Promise<void> {
  await seedSession(session);
  const before = await snapshot();
  const calls = [vi.spyOn(db, 'prepare'), vi.spyOn(db, 'batch'), vi.spyOn(db, 'exec')];

  await telegramUpdate(update);

  for (const call of calls) {
    expect(call).not.toHaveBeenCalled();
    call.mockRestore();
  }
  expect(await snapshot()).toEqual(before);
  expect(await readSession()).toEqual(session);
  expect(replies).not.toEqual([]);
  expect(buttonData(replies!)).toEqual([]);
}

describe('a session that is saving', () => {
  beforeAll(() => {
    fetchMock
      .get(TELEGRAM_ORIGIN)
      .intercept({ path: () => replies !== null, method: 'POST' })
      .reply((opts) => {
        replies!.push(parseBody(opts.body));
        return { statusCode: 200, data: { ok: true, result: {} } };
      })
      .persist();
  });

  afterAll(() => {
    replies = null;
  });

  beforeEach(async () => {
    replies = [];
    await migrate();
    await seedRentals();
  });

  const cases = SAVING.flatMap(({ flow, session }) => BUTTONS.map((button) => ({ flow, session, button })));

  it.each(cases)('$flow: button $button leaves it alone', async ({ session, button }) => {
    await expectUntouched(session, callbackUpdate(1, button));
  });

  const texts = SAVING.flatMap(({ flow, session }) => TEXTS.map((text) => ({ flow, session, text })));

  it.each(texts)('$flow: typed "$text" leaves it alone', async ({ session, text }) => {
    await expectUntouched(session, messageUpdate(1, text));
  });
});

it('T09 protects all saving flows and picker entry points behind the gate', async () => {
  const config = {
    ...testEnv,
    RENT_SELECTOR: (env as unknown as { TEST_FICTIONAL_GATE: DurableObjectNamespace }).TEST_FICTIONAL_GATE,
    RENT_DB: db,
    APP_VERSION: { id: 'test' },
  };
  await migrate();
  await seedRentals();
  await seal(fixture);
  const before = await snapshot();
  const queries = vi.spyOn(db, 'prepare');
  const batch = vi.spyOn(db, 'batch');
  let seq = 0;
  const key = 'session:1:' + USER_ID;
  const telegram = stubTelegram(500);
  for (const { session } of SAVING) {
    await config.SESSION_KV.put(key, JSON.stringify(session));
    const updates = [
      ...[...BUTTONS, 'tenancy:recT1', 'mi:r:recR1'].map((button) => callbackUpdate(++seq, tagButton(1, button))),
      ...TEXTS.map((text) => {
        const update = messageUpdate(++seq, text) as { message: { date: number } };
        update.message.date = Math.floor(Date.now() / 1000) + 1;
        return update;
      }),
    ];
    for (const update of updates) {
      const res = await staging.fetch(
        new Request('https://bot.invalid', {
          method: 'POST',
          headers: { 'X-Telegram-Bot-Api-Secret-Token': config.TELEGRAM_WEBHOOK_SECRET },
          body: JSON.stringify(update),
        }),
        config,
      );
      expect(res.status).toBe(200);
      expect(await config.SESSION_KV.get(key)).toBe(JSON.stringify(session));
    }
  }
  expect(queries).toHaveBeenCalledTimes(seq);
  for (const [query] of queries.mock.calls) {
    expect(query).toContain('schema_json');
    expect(query).not.toContain('UNION ALL');
  }
  expect(batch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  expect(await snapshot()).toEqual(before);
  expect(buttonData(telegram)).toEqual([]);
}, 30000);
