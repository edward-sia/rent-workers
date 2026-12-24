import {comparison} from '../airtable';
import { fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Update } from 'grammy/types';
import { createBot } from '../../src/bot';
import { melbourneDateISO } from '../../src/format';
import {
  AIRTABLE_ORIGIN,
  CHARGES,
  PAYMENTS,
  ROOMS,
  TENANCIES,
  TENANTS,
  USER_ID,
  callbackUpdate,
  messageUpdate,
  parseBody,
  testEnv,
} from './helpers';

vi.setConfig({ testTimeout: 60000 });
const PROPS = 'tblProperties0001';
const CHANGES = 'tblRentChanges001';
const enabled = {
  ...testEnv,
  PORTFOLIO_ENABLED: 'true',
  PROPERTIES_TABLE_ID: PROPS,
  RENT_CHANGES_TABLE_ID: CHANGES,
};
const key = 'session:' + USER_ID;
const today = melbourneDateISO();
const due = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 1)).toISOString().slice(0, 10);
type RecordRow = { id: string; fields: Record<string, unknown>; createdTime?: string };
let tables: Record<string, RecordRow[]>;
let writes: string[];
let updates: any[];
let seq: number;
let failTable: string;
let bot: ReturnType<typeof createBot>;
function init(config = enabled) {
  bot = createBot(comparison(config));
  bot.api.config.use(async (_prev, method, payload) => {
    updates.push({ method, ...payload, mockId: seq });
    return { ok: true, result: { message_id: 'message_id' in payload ? payload.message_id : seq } } as never;
  });
}
async function send(update: object) {
  await bot.handleUpdate(update as Update);
}
const say = (text: string) => send(messageUpdate(++seq, text));
const last = () => updates.filter(x => x.text && x.method !== 'answerCallbackQuery').at(-1);
function button(label: string) {
  const rows = last()?.reply_markup?.inline_keyboard ?? [];
  const found = rows.flat().find((x: { text: string }) => x.text.includes(label));
  if (!found) throw Error('Missing ' + label + ' in ' + JSON.stringify(last()));
  expect(new TextEncoder().encode(found.callback_data).length).toBeLessThanOrEqual(64);
  return found.callback_data as string;
}
const tap = (label: string) => {
  const msg = last();
  const update = callbackUpdate(++seq, button(label)) as any;
  update.callback_query.message.message_id = msg.message_id ?? msg.mockId;
  return send(update);
};
async function openAlex() {
  await say('/portfolio');
  await tap('Example');
  await tap('12E-R1');
}
beforeEach(async () => {
  await testEnv.SESSION_KV.delete(key);
  seq = 100;
  updates = [];
  writes = [];
  failTable = '';
  tables = {
    [PROPS]: [{ id: 'recP', fields: { Name: '12 Example St', 'Rental Mode': 'By room' } }],
    [ROOMS]: [
      { id: 'recR', fields: { Code: '12E-R1', Property: ['recP'], Status: 'Occupied', 'Default Rent': 900 } },
      { id: 'recV', fields: { Code: '12E-R2', Property: ['recP'], Status: 'Vacant', 'Default Rent': 800 } },
    ],
    [TENANTS]: [{ id: 'recA', fields: { Name: 'Alex' } }],
    [TENANCIES]: [
      {
        id: 'recL',
        fields: {
          Label: '12E-R1 Alex',
          Room: ['recR'],
          Tenant: ['recA'],
          'Start Date': today,
          'Due Day': 1,
          'Monthly Rent': 900,
          Frequency: 'Monthly',
        },
      },
    ],
    [CHARGES]: [
      {
        id: 'recC',
        fields: {
          Label: 'February rent',
          Tenancy: ['recL'],
          Type: 'Rent',
          Period: due.slice(0, 7),
          'Due Date': due,
          Amount: 900,
          Balance: 900,
          Status: 'Due',
        },
      },
    ],
    [CHANGES]: [],
    [PAYMENTS]: [],
  };
  fetchMock.activate();
  fetchMock.disableNetConnect();
  for (const method of ['GET', 'POST', 'PATCH']) {
    fetchMock
      .get(AIRTABLE_ORIGIN)
      .intercept({ method, path: /.*/ })
      .reply<object>(opts => {
        const url = new URL(opts.path!, AIRTABLE_ORIGIN);
        const [table, id] = url.pathname.split('/').slice(3);
        const rows = tables[table!] ?? [];
        if (method === 'GET') {
          const target = url.searchParams
            .get('filterByFormula')
            ?.match(/RECORD_ID\(\)\s*=\s*["']([^"']+)/)?.[1];
          return { statusCode: 200, data: { records: rows.filter(r => !target || r.id === target) } };
        }
        writes.push(method + ' ' + table);
        if (failTable === table) return { statusCode: 500, data: { error: 'private failure' } };
        const fields = parseBody(opts.body).fields;
        const row: RecordRow =
          method === 'POST'
            ? {
                id: 'recNew' + writes.length,
                fields: {},
                createdTime: new Date(1700000000000 + writes.length * 1000).toISOString(),
              }
            : rows.find(x => x.id === id)!;
        Object.assign(row.fields, fields);
        if (table === CHARGES) row.fields.Balance = row.fields.Amount;
        if (method === 'POST') rows.push(row);
        if (failTable === 'after:' + table)
          return { statusCode: 504, data: { error: 'response lost after create' } };
        return { statusCode: 200, data: row };
      })
      .persist();
  }
  init();
});
afterEach(() => fetchMock.deactivate());
describe('/portfolio', { timeout: 60000 }, () => {
  it('shows a historical bond and its receipt while adjusting only the future rent bill', async () => {
    tables[TENANCIES]![0]!.fields['Start Date'] = '2020-08-01';
    const paid = {
      Tenancy: ['recL'], Period: '2020-08', 'Due Date': '2020-08-01', Balance: 0, Status: 'Paid',
    };
    tables[CHARGES]!.push(
      { id: 'recOld', fields: { ...paid, Label: 'August rent', Type: 'Rent', Amount: 900, Payments: ['recPaid'] } },
      { id: 'recBond', fields: { ...paid, Label: 'Bond', Type: 'Bond', Amount: 700, Payments: ['recReceipt'] } },
    );
    tables[PAYMENTS]!.push(
      { id: 'recPaid', fields: { Label: 'Rent paid', Charge: ['recOld'], Amount: 900 } },
      { id: 'recReceipt', fields: { Label: 'Bond paid', Charge: ['recBond'], Amount: 700 } },
    );
    const oldBills = structuredClone(tables[CHARGES]!.slice(1));
    const receipts = structuredClone(tables[PAYMENTS]);
    await openAlex();
    await tap('Tenancy records');
    expect(last().text).toContain('2020-08-01 Bond');
    expect(last().text).toContain('Received $700.00');
    await tap('Back');
    await tap('Adjust one bill');
    await tap('$900');
    await say('850');
    await say('Discount');
    await tap('Confirm adjustment');
    expect(writes).toEqual(['POST ' + CHANGES, 'PATCH ' + CHARGES]);
    expect(tables[CHANGES]![0]!.fields.Charge).toEqual(['recC']);
    expect(tables[CHARGES]![0]!.fields.Amount).toBe(850);
    expect(tables[CHARGES]!.slice(1)).toEqual(oldBills);
    expect(tables[PAYMENTS]).toEqual(receipts);
  });

  it('browses from a private property to the current tenancy without writing', async () => {
    await say('/help');
    expect(last().text).toContain('/portfolio');
    await openAlex();
    expect(last().text).toContain('Alex');
    expect(last().text).toContain('$900');
    button('Change rent');
    button('Adjust one bill');
    await tap('Tenancy records');
    expect(last().text).toContain('900');
    expect(writes).toEqual([]);
  });
  it('rejects non-owner, group entry, forwarded buttons and cross-chat text without changing the draft', async () => {
    await send(messageUpdate(++seq, '/portfolio', 987));
    expect(last().text).not.toContain('Example');
    const group = { id: -12, type: 'group' };
    const msg = messageUpdate(++seq, '/portfolio') as any;
    msg.message.chat = group;
    await send(msg);
    expect(last().text).not.toContain('Example');
    await say('/portfolio');
    const old = button('Add property');
    await tap('Add property');
    const before = await testEnv.SESSION_KV.get(key);
    for (const text of ['Other chat', '/cancel', '/pay']) {
      const m = messageUpdate(++seq, text) as any;
      m.message.chat = group;
      await send(m);
    }
    const cb = callbackUpdate(++seq, old) as any;
    cb.callback_query.message.chat = group;
    await send(cb);
    await send(callbackUpdate(++seq, old));
    await say('/movein');
    expect(await testEnv.SESSION_KV.get(key)).toBe(before);
    expect(writes).toEqual([]);
  });
  it('keeps an existing wizard and hides the command when disabled', async () => {
    const session = JSON.stringify({ flow: 'pay', step: 'enter_amount' });
    await testEnv.SESSION_KV.put(key, session);
    await say('/portfolio');
    expect(await testEnv.SESSION_KV.get(key)).toBe(session);
    init({ ...enabled, PORTFOLIO_ENABLED: 'false' });
    await say('/help');
    expect(last().text).not.toContain('/portfolio');
  });
  it('saves a property then one room, never replays a stale confirmation and leaves saved rows on cancel', async () => {
    await say('/portfolio');
    await tap('Add property');
    await say('27 Sample Rd');
    await tap('By room');
    expect(writes).toEqual([]);
    const old = button('Save property');
    await tap('Save property');
    await tap('Add room');
    await say('27S-R1');
    await say('850');
    await tap('Save room');
    expect(writes).toEqual(['POST ' + PROPS, 'POST ' + ROOMS]);
    expect(tables[ROOMS]!.at(-1)!.fields).toMatchObject({
      Code: '27S-R1',
      Property: ['recNew1'],
      'Default Rent': 850,
      Status: 'Vacant',
    });
    await tap('Add another');
    await send(callbackUpdate(++seq, old));
    await say('/cancel');
    expect(writes).toHaveLength(2);
  });
  it('preserves a partially saved entire property and reports an uncertain room create', async () => {
    await say('/portfolio');
    await tap('Add property');
    await say('Flat');
    await tap('Entire property');
    await say('FLAT');
    await say('950');
    failTable = ROOMS;
    await tap('Save property');
    expect(writes).toHaveLength(2);
    expect(last().text).toMatch(/check/i);
    expect(last().text).not.toContain('private failure');
  });
  it('archives a vacant space and restores the same record', async () => {
    await say('/portfolio');
    await tap('Example');
    await tap('12E-R2');
    await tap('Room settings');
    await tap('Archive');
    await tap('Confirm');
    expect(tables[ROOMS]![1]!.fields.Status).toBe('Archived');
    await say('/portfolio');
    await tap('Example');
    await tap('Archived');
    await tap('12E-R2');
    await tap('Restore');
    await tap('Confirm');
    expect(tables[ROOMS]![1]!.fields.Status).toBe('Vacant');
  });
  it('rejects a stale archive review if someone booked the room', async () => {
    await say('/portfolio');
    await tap('Example');
    await tap('12E-R2');
    await tap('Room settings');
    await tap('Archive');
    tables[TENANCIES]![0]!.fields.Room = ['recV'];
    await tap('Confirm');
    expect(writes).toEqual([]);
  });
  it('hands off into the existing private move-in flow for the selected room', async () => {
    await say('/portfolio');
    await tap('Example');
    await tap('12E-R2');
    await tap('Move tenant in');
    expect(JSON.parse((await testEnv.SESSION_KV.get(key))!)).toMatchObject({
      flow: 'movein',
      roomId: 'recV',
      privateChatId: USER_ID,
      step: 'mi_enter_name',
    });
    expect(writes).toEqual([]);
  });
  it('schedules, adjusts, restores and cancels while preserving the baseline and bill ID', async () => {
    await openAlex();
    await tap('Change rent');
    await tap('Later date');
    await say(due);
    await say('950');
    await tap('Skip');
    await tap('Confirm');
    expect(tables[CHARGES]![0]!.fields.Amount).toBe(950);
    await openAlex();
    await tap('Adjust one bill');
    await tap('950');
    await say('850');
    await say('Discount');
    await tap('Confirm');
    expect(tables[CHARGES]![0]!.fields.Amount).toBe(850);
    await openAlex();
    await tap('Adjust one bill');
    await tap('850');
    await tap('Restore');
    await say('Corrected');
    await tap('Confirm');
    expect(tables[CHARGES]![0]!.fields.Amount).toBe(950);
    await openAlex();
    await tap('Rent changes');
    await tap('Ongoing');
    await tap('Cancel scheduled');
    await tap('Confirm');
    expect(tables[CHARGES]![0]!.fields.Amount).toBe(900);
    expect(tables[TENANCIES]![0]!.fields['Monthly Rent']).toBe(900);
    expect(tables[CHANGES]!.map(x => x.fields.Type)).toEqual(['Ongoing', 'One-off', 'Restore', 'Cancel']);
    expect(tables[CHANGES]![1]!.fields).toMatchObject({
      Charge: ['recC'],
      Tenancy: ['recL'],
      'Previous Amount': 950,
      'New Amount': 850,
      Reason: 'Discount',
    });
  });
  it('blocks an adjustment if a payment appeared after review', async () => {
    await openAlex();
    await tap('Adjust one bill');
    await tap('900');
    await say('850');
    await say('Discount');
    Object.assign(tables[CHARGES]![0]!.fields, { Balance: 500, Payments: ['recPaid'] });
    await tap('Confirm');
    expect(writes).toEqual([]);
  });
});

it('does not save a payment when a previously displayed balance changes', async () => {
  await testEnv.SESSION_KV.put(
    key,
    JSON.stringify({
      flow: 'pay',
      step: 'confirm',
      opId: '0123456789ab',
      chargeId: 'recC',
      tenancyId: 'recL',
      chargeLabel: 'February rent',
      chargeBalance: 950,
      amount: 950,
      date: today,
      method: 'Cash',
    }),
  );
  await send(callbackUpdate(++seq, 'confirm:yes:0123456789ab'));
  expect(writes).toEqual([]);
  expect(last().text).toContain('/pay');
});

it('preserves the move-out picker even though its step is idle', async () => {
  const state = JSON.stringify({ flow: 'moveout', step: 'idle', choices: {} });
  await testEnv.SESSION_KV.put(key, state);
  await say('/portfolio');
  expect(await testEnv.SESSION_KV.get(key)).toBe(state);
});
it('retains valid amount and reason while editing the same bill and invalidates the old review', async () => {
  await openAlex();
  await tap('Adjust one bill');
  await tap('900');
  await say('850');
  await say('Discount');
  const old = button('Confirm');
  await tap('Edit');
  await tap('Adjust amount');
  await tap('850');
  await tap('Discount');
  expect(button('Confirm')).not.toBe(old);
  expect(writes).toEqual([]);
});
it('paginates duplicate labels, distinguishes them and refuses expired taps', async () => {
  for (let i = 0; i < 9; i++)
    tables[PROPS]!.push({ id: 'recSame' + i, fields: { Name: 'Same', 'Rental Mode': 'By unit' } });
  await say('/portfolio');
  await tap('Next');
  const labels = last()
    .reply_markup.inline_keyboard.flat()
    .map((b: { text: string }) => b.text);
  expect(new Set(labels).size).toBe(labels.length);
  const old = button('Previous');
  await testEnv.SESSION_KV.delete(key);
  await send(callbackUpdate(++seq, old));
  expect(updates.at(-1).text).toContain('expired');
  expect(writes).toEqual([]);
});
it('keeps the private restriction during the move-in handoff including misaddressed commands', async () => {
  await say('/portfolio');
  await tap('Example');
  await tap('12E-R2');
  await tap('Move tenant in');
  const before = await testEnv.SESSION_KV.get(key);
  for (const text of ['Alex', '/cancel', '/help@another_bot']) {
    const m = messageUpdate(++seq, text) as any;
    m.message.chat = { id: -1, type: 'group' };
    await send(m);
  }
  await say('/unknown');
  expect(await testEnv.SESSION_KV.get(key)).toBe(before);
});
it('finishes a missing whole-property space without recreating the property', async () => {
  tables[PROPS]!.push({ id: 'recFlat', fields: { Name: 'Flat', 'Rental Mode': 'Entire property' } });
  await say('/portfolio');
  await tap('Flat');
  await tap('Add space');
  await tap('Use FLAT');
  await say('900');
  await tap('Save space');
  expect(writes).toEqual(['POST ' + ROOMS]);
  expect(tables[ROOMS]!.at(-1)!.fields.Property).toEqual(['recFlat']);
  await tap('Finish');
  button('Edit property');
});
it('saves edits independently and rejects duplicates including archived codes', async () => {
  tables[ROOMS]![0]!.fields.Status = 'Archived';
  await say('/portfolio');
  await tap('Example');
  await tap('Edit property');
  await say('New label');
  await tap('Confirm');
  await tap('Finish');
  await tap('12E-R2');
  await tap('Room settings');
  await tap('Edit code');
  await say('12e-r1');
  expect(last().text).toMatch(/in use/);
  await say('NEW2');
  await tap('Confirm');
  await tap('Finish');
  await tap('NEW2');
  await tap('Room settings');
  await tap('Edit default');
  await say('888.25');
  await tap('Confirm');
  expect(tables[ROOMS]![1]!.fields).toMatchObject({
    Code: 'NEW2',
    'Default Rent': 888.25,
    Property: ['recP'],
  });
  expect(writes).toEqual(['PATCH ' + PROPS, 'PATCH ' + ROOMS, 'PATCH ' + ROOMS]);
});

it('returns to rental mode from a whole-property code and supports units', async () => {
  await say('/portfolio');
  await tap('Add property');
  await say('New');
  await tap('Entire property');
  await tap('Back');
  await tap('By unit');
  await tap('Save property');
  await tap('Add unit');
  button('Use NEW-U1');
  expect(writes).toEqual(['POST ' + PROPS]);
});

it('requires another rent review after a same-name renter relink', async () => {
  await openAlex();
  await tap('Adjust one bill');
  await tap('900');
  await say('850');
  await say('Discount');
  tables[TENANTS]!.push({ id: 'recOther', fields: { Name: 'Alex' } });
  tables[TENANCIES]![0]!.fields.Tenant = ['recOther'];
  await tap('Confirm');
  expect(last().text).toContain('Review again');
  expect(writes).toEqual([]);
});

it('refuses to treat an unlinked rent bill as a missing period', async () => {
  await openAlex();
  await tap('Change rent');
  await tap('Later date');
  await say(due);
  await say('950');
  await tap('Skip');
  delete tables[CHARGES]![0]!.fields.Tenancy;
  await tap('Confirm');
  expect(last().text).toMatch(/unlinked/i);
  expect(writes).toEqual([]);
});

it.each(['mi', 'mo'])('rejects stale %s cancellation without erasing a newer review', async prefix => {
  const state = JSON.stringify({
    flow: prefix === 'mi' ? 'movein' : 'moveout',
    step: prefix + '_confirm',
    opId: '123456789abc',
  });
  await testEnv.SESSION_KV.put(key, state);
  await send(callbackUpdate(++seq, prefix + ':cancel'));
  await send(callbackUpdate(++seq, prefix + ':cancel:aaaaaaaaaaaa'));
  expect(await testEnv.SESSION_KV.get(key)).toBe(state);
  expect(updates.every(x => x.method !== 'editMessageText')).toBe(true);
});

it.each([true, false])(
  'checks linked identity before recording a partial receipt (relinked %s)',
  async relink => {
    await say('/pay');
    await tap('Alex');
    await tap('February');
    await say('300');
    await tap('Cash');
    await send(callbackUpdate(++seq, 'date:' + today));
    if (relink) {
      tables[TENANTS]!.push({ id: 'recOther', fields: { Name: 'Alex' } });
      tables[TENANCIES]![0]!.fields.Tenant = ['recOther'];
    }
    await tap('Confirm');
    if (relink) {
      expect(writes).toEqual([]);
      expect(last().text).toContain('/pay');
      return;
    }
    expect(tables[PAYMENTS]![0]!.fields).toMatchObject({
      Amount: 300,
      Charge: ['recC'],
      Label: expect.stringMatching(/^Alex /),
    });
  },
);

it('keeps two independent saves, suggests the next code and discards only the unfinished room', async () => {
  tables[PROPS] = [];
  tables[ROOMS] = [];
  await say('/portfolio');
  await tap('Add property');
  await say('27 Sample Rd');
  await tap('By room');
  await tap('Save property');
  await tap('Add room');
  await tap('Use 27S-R1');
  await say('850');
  await tap('Save room');
  await tap('Add another');
  await tap('Use 27S-R2');
  await say('860');
  await tap('Save room');
  await tap('Add another');
  await tap('Use 27S-R3');
  await tap('Cancel');
  button('27S-R1');
  button('27S-R2');
  expect(writes).toEqual(['POST ' + PROPS, 'POST ' + ROOMS, 'POST ' + ROOMS]);
});

it('shows a former agreement and linked receipt without rent edit actions', async () => {
  Object.assign(tables[TENANCIES]![0]!.fields, { 'Start Date': '2020-01-01', 'End Date': '2021-01-01' });
  tables[PAYMENTS]!.push({
    id: 'recPaid',
    fields: { Label: 'Receipt', Charge: ['recC'], Amount: 100, 'Paid Date': '2021-01-01' },
  });
  await openAlex();
  await tap('Former tenancies');
  await tap('Alex');
  expect(last().text).toContain('Last monthly rent');
  expect(JSON.stringify(last())).not.toContain('Change rent');
  await tap('Tenancy records');
  expect(last().text).toContain('Received $100.00');
  expect(writes).toEqual([]);
});

it('creates only the missing rent explicitly reviewed inside the normal horizon', async () => {
  const day = Number(today.slice(8));
  const first = day <= 28 ? today : due;
  Object.assign(tables[TENANCIES]![0]!.fields, {
    'Start Date': '2020-01-01',
    'Due Day': day <= 28 ? day : 1,
    'End Date': first === today ? due : first,
  });
  tables[CHARGES] = [];
  await openAlex();
  await tap('Change rent');
  await tap('$900');
  await say('970');
  await tap('Skip');
  const count = last().text.match(/Create missing rent/g)?.length;
  expect(count).toBeGreaterThan(0);
  expect(writes).toEqual([]);
  await tap('Confirm');
  expect(tables[CHARGES]).toHaveLength(count);
  expect(tables[CHARGES]![0]!.fields).toMatchObject({ Tenancy: ['recL'], Amount: 970, 'Due Date': first });
});
it('refuses an oversized review before appending history', async () => {
  for (const i of [1, 2]) {
    const date = new Date(Date.UTC(+due.slice(0, 4), +due.slice(5, 7) - 1 + i, 1)).toISOString().slice(0, 10);
    tables[CHARGES]!.push({
      id: 'recExtra' + i,
      fields: { ...tables[CHARGES]![0]!.fields, Period: date.slice(0, 7), 'Due Date': date },
    });
  }
  await openAlex();
  await tap('Change rent');
  await tap('Later date');
  await say(due);
  await say('950');
  await tap('Skip');
  await tap('Confirm');
  expect(last().text).toContain('too many writes');
  expect(writes).toEqual([]);
});

it('does not replay a duplicate-label create when Airtable saved but returned a gateway timeout', async () => {
  await say('/portfolio');
  await tap('Add property');
  await say('12 Example St');
  await tap('By room');
  expect(last().text).toContain('already uses');
  const old = button('Save separate');
  failTable = 'after:' + PROPS;
  await tap('Save separate');
  expect(last().text).toContain('could not be verified');
  await send(callbackUpdate(++seq, old));
  expect(tables[PROPS]).toHaveLength(2);
  expect(writes).toEqual(['POST ' + PROPS]);
});

it('rejects delayed text and a failed confirmation claim without losing the draft', async () => {
  await say('/portfolio');
  await tap('Add property');
  await send(messageUpdate(seq - 1, 'Delayed name'));
  await say('New place');
  await tap('By room');
  const stored = await testEnv.SESSION_KV.get(key);
  init({
    ...enabled,
    CONFIRM_LOCK: {
      idFromName() {
        throw Error('unavailable');
      },
    } as unknown as typeof enabled.CONFIRM_LOCK,
  });
  await tap('Save property');
  expect(last().text).toContain('Nothing was written');
  expect(await testEnv.SESSION_KV.get(key)).toBe(stored);
  expect(writes).toEqual([]);
});
