import { fetchMock } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/types';
import {
  PRIVATE_DETAIL,
  type Stored,
  db,
  insert,
  loseBatch,
  migrate,
  readSession,
  rejectWrites,
  seedSession,
  snapshot,
  sql,
  stored,
  telegramUpdate,
} from './d1-bot';
import {
  TELEGRAM_ORIGIN,
  USER_ID,
  callbackUpdate,
  loggedText,
  messageUpdate,
  parseBody,
  testEnv,
} from './helpers';

const today = '2026-12-09';
const due = '2027-01-01';
const group = { id: -12, type: 'group' };
const lease = {
  id: 'recL',
  label: '12E-R1 Alex',
  room_id: 'recR',
  tenant_id: 'recA',
  start_date: today,
  due_day: 1,
  monthly_cents: 90_000,
};
const bill = {
  id: 'recC',
  label: 'January rent',
  tenancy_id: 'recL',
  kind: 'Rent',
  period: '2027-01',
  due_date: due,
  amount_cents: 90_000,
};
const ongoing = {
  id: 'recOngoing',
  tenancy_id: 'recL',
  kind: 'Ongoing',
  effective_date: due,
  previous_cents: 90_000,
  new_cents: 95_000,
  created_at: '2026-12-01T00:00:00.000Z',
};
const oneOff = {
  ...ongoing,
  id: 'recOneOff',
  charge_id: 'recC',
  kind: 'One-off',
  previous_cents: 95_000,
  new_cents: 85_000,
  reason: 'Discount',
};

let updates: any[];
let seq: number;
let settings: Partial<Env>;

function setClock(date: string) {
  vi.setSystemTime(new Date(`${date}T01:00:00Z`));
}

function stubClock() {
  vi.useFakeTimers({ toFake: ['Date'] });
  setClock(today);
  const timer = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    timer(fn, ms === 1050 ? 0 : ms, ...args),
  );
}

function recordTelegram() {
  fetchMock
    .get(TELEGRAM_ORIGIN)
    .intercept({ path: /.*/, method: 'POST' })
    .reply<object>((opts) => {
      const method = String(opts.path).split('/').at(-1);
      const payload = parseBody(opts.body);
      if (method === 'answerCallbackQuery') {
        updates.push({ method, ...payload });
        return { statusCode: 200, data: { ok: true, result: true } };
      }
      const message_id = payload.message_id ?? ++seq;
      updates.push({ method, ...payload, message_id });
      return { statusCode: 200, data: { ok: true, result: { message_id } } };
    })
    .persist();
}

async function send(update: object) {
  const response = await telegramUpdate(update, settings);
  expect(response.status).toBe(200);
}
const say = (text: string) => send(messageUpdate(++seq, text));
function sayInGroup(text: string) {
  const update = messageUpdate(++seq, text) as any;
  update.message.chat = group;
  return send(update);
}
function press(data: string, messageId: number, chat?: object) {
  const update = callbackUpdate(++seq, data) as any;
  update.callback_query.message.message_id = messageId;
  if (chat) update.callback_query.message.chat = chat;
  return send(update);
}
const last = () => updates.filter((x) => x.text && x.method !== 'answerCallbackQuery').at(-1);
const labels = (): string[] =>
  (last()?.reply_markup?.inline_keyboard ?? []).flat().map((x: { text: string }) => x.text);
function button(label: string): string {
  const rows = last()?.reply_markup?.inline_keyboard ?? [];
  const found = rows.flat().find((x: { text: string }) => x.text.includes(label));
  if (!found) throw Error('Missing ' + label + ' in ' + JSON.stringify(last()));
  expect(new TextEncoder().encode(found.callback_data).length).toBeLessThanOrEqual(64);
  return found.callback_data;
}
function hold(label: string) {
  const data = button(label);
  const messageId = last().message_id;
  return () => press(data, messageId);
}
const tap = (label: string) => hold(label)();
async function tapAll(...choices: string[]) {
  for (const choice of choices) await tap(choice);
}

async function openAlex() {
  await say('/portfolio');
  await tapAll('Example', '12E-R1');
}
async function openVacantRoom() {
  await say('/portfolio');
  await tapAll('Example', '12E-R2');
}
async function reviewDiscount() {
  await openAlex();
  await tapAll('Adjust one bill', '900');
  await say('850');
  await say('Discount');
}
async function reviewRentFromDue(amount = '950') {
  await openAlex();
  await tapAll('Change rent', 'Later date');
  await say(due);
  await say(amount);
  await tap('Skip');
}

async function records() {
  const tables = await snapshot();
  return {
    ...tables,
    tenancies: tables.tenancies.map((row: Stored) => ({ ...row, billing_revision: undefined })),
  };
}
const saves = () => sql('SELECT count(*) AS n FROM operations').first<number>('n');
const relinkToSameName = async () => {
  await insert('tenants', { id: 'recOther', name: 'Alex' });
  await sql("UPDATE tenancies SET tenant_id='recOther' WHERE id='recL'").run();
};

beforeEach(async () => {
  stubClock();
  seq = 100;
  updates = [];
  settings = { PORTFOLIO_ENABLED: 'true' };
  await migrate();
  await insert('properties', { id: 'recP', name: '12 Example St', mode: 'By room' });
  await insert(
    'rooms',
    { id: 'recR', code: '12E-R1', property_id: 'recP', status: 'Occupied', default_cents: 90_000 },
    { id: 'recV', code: '12E-R2', property_id: 'recP', status: 'Vacant', default_cents: 80_000 },
  );
  await insert('tenants', { id: 'recA', name: 'Alex' });
  await insert('tenancies', lease);
  await insert('charges', bill);
  fetchMock.activate();
  fetchMock.disableNetConnect();
  recordTelegram();
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('/portfolio', () => {
  it('shows a historical bond and its receipt while adjusting only the future rent bill', async () => {
    await sql("UPDATE tenancies SET start_date='2020-08-01' WHERE id='recL'").run();
    const past = { ...bill, period: '2020-08', due_date: '2020-08-01' };
    await insert(
      'charges',
      { ...past, id: 'recOld', label: 'August rent' },
      { ...past, id: 'recBond', label: 'Bond', kind: 'Bond', amount_cents: 70_000 },
    );
    await insert(
      'payments',
      { id: 'recPaid', label: 'Rent paid', charge_id: 'recOld', amount_cents: 90_000 },
      { id: 'recReceipt', label: 'Bond paid', charge_id: 'recBond', amount_cents: 70_000 },
    );
    const before = await records();
    await openAlex();
    await tap('Tenancy records');
    expect(last().text).toContain('2020-08-01 Bond');
    expect(last().text).toContain('Received $700.00');
    await tapAll('Back', 'Adjust one bill', '$900');
    await say('850');
    await say('Discount');
    await tap('Confirm adjustment');
    expect(await records()).toEqual({
      ...before,
      charges: [{ ...before.charges[0], amount_cents: 85_000 }, ...before.charges.slice(1)],
      rent_changes: [expect.objectContaining({ charge_id: 'recC', kind: 'One-off', new_cents: 85_000 })],
    });
  });

  it('browses from a private property to the current tenancy without writing', async () => {
    const before = await snapshot();
    await say('/help');
    expect(last().text).toContain('/portfolio');
    await openAlex();
    expect(last().text).toContain('Alex');
    expect(last().text).toContain('$900');
    button('Change rent');
    button('Adjust one bill');
    await tap('Tenancy records');
    expect(last().text).toContain('$900.00 left of $900.00');
    expect(await snapshot()).toEqual(before);
    expect(await saves()).toBe(0);
  });

  it('rejects non-owner, group entry, forwarded buttons and cross-chat text without changing the draft', async () => {
    const rows = await snapshot();
    await send(messageUpdate(++seq, '/portfolio', 987));
    expect(last().text).toContain('Unauthorised');
    expect(last().text).not.toContain('Example');
    await sayInGroup('/portfolio');
    expect(last().text).toBe('Open /portfolio in your private chat with the bot.');
    await say('/portfolio');
    const old = button('Add property');
    const oldMessage = last().message_id;
    await tap('Add property');
    const current = button('Cancel');
    const currentMessage = last().message_id;
    const before = await readSession();
    for (const text of ['Other chat', '/cancel', '/pay']) await sayInGroup(text);
    await press(old, oldMessage, group);
    await press(current, currentMessage, group);
    await press(old, oldMessage);
    await press(current, currentMessage + 1);
    expect(updates.at(-1)).toMatchObject({
      method: 'answerCallbackQuery',
      text: 'This step has expired. Open /portfolio again.',
    });
    await say('/movein');
    expect(before.portfolio.draft).toEqual({ kind: 'addProperty' });
    expect(await readSession()).toEqual(before);
    expect(await snapshot()).toEqual(rows);
  });

  it('keeps an existing wizard and hides the command when disabled', async () => {
    const session = { flow: 'pay', step: 'enter_amount' };
    await seedSession(session);
    await say('/portfolio');
    expect(await readSession()).toEqual(session);
    settings = { PORTFOLIO_ENABLED: 'false' };
    await say('/help');
    expect(last().text).toContain('/pay');
    expect(last().text).not.toContain('/portfolio');
  });

  it('refuses an open review once management is switched off, while payments and reminders keep reading', async () => {
    await reviewDiscount();
    const confirm = hold('Confirm');
    const before = await snapshot();
    settings = { PORTFOLIO_ENABLED: 'false' };
    await confirm();
    expect(updates.at(-1)).toMatchObject({
      method: 'answerCallbackQuery',
      text: 'This step has expired. Open /portfolio again.',
    });
    await say('/portfolio');
    expect(last().text).toBe('Portfolio management is unavailable.');
    await say('/cancel');
    await sql("UPDATE charges SET due_date='2026-12-20', period='2026-12' WHERE id='recC'").run();
    await say('/reminder');
    expect(last().text).toContain('12E-R1 Alex - subtotal $900.00');
    await say('/pay');
    await tap('Alex');
    expect(labels()).toEqual([expect.stringContaining('January rent — $900.00'), '↩ Back']);
    expect(await saves()).toBe(0);
    expect((await stored('charges'))[0]!.amount_cents).toBe(before.charges[0].amount_cents);
    expect(await stored('rent_changes')).toEqual([]);
  });

  it('saves a property then one room, never replays a stale confirmation and leaves saved rows on cancel', async () => {
    const before = await snapshot();
    await say('/portfolio');
    await tap('Add property');
    await say('27 Sample Rd');
    await tap('By room');
    expect(await snapshot()).toEqual(before);
    const old = hold('Save property');
    await tap('Save property');
    await tap('Add room');
    await say('27S-R1');
    await say('850');
    await tap('Save room');
    const after = await snapshot();
    const property = after.properties.at(-1)!;
    expect(after).toEqual({
      ...before,
      properties: [...before.properties, expect.objectContaining({ name: '27 Sample Rd', mode: 'By room' })],
      rooms: [
        ...before.rooms,
        expect.objectContaining({
          code: '27S-R1',
          property_id: property.id,
          default_cents: 85_000,
          status: 'Vacant',
        }),
      ],
    });
    await tap('Add another');
    await old();
    await say('/cancel');
    expect(await snapshot()).toEqual(after);
    expect(await saves()).toBe(2);
  });

  async function reviewWholeProperty() {
    await say('/portfolio');
    await tap('Add property');
    await say('Flat');
    await tap('Entire property');
    await say('FLAT');
    await say('950');
  }

  it('saves neither an entire property nor its space when the space is refused', async () => {
    await reviewWholeProperty();
    const before = await snapshot();
    const old = hold('Save property');
    await rejectWrites('rooms', 'INSERT');
    await tap('Save property');
    expect(last().text).toBe('Nothing was saved. Open /portfolio to review the records again.');
    expect(JSON.stringify(updates)).not.toContain(PRIVATE_DETAIL);
    await old();
    expect(await snapshot()).toEqual(before);
    expect(await saves()).toBe(0);
  });

  it('reports an entire property as uncertain when the reply is lost before saving, and does not retry', async () => {
    await reviewWholeProperty();
    const before = await snapshot();
    const old = hold('Save property');
    const batch = loseBatch('before commit');
    await tap('Save property');
    expect(last().text).toMatch(
      /^Save status uncertain\. Check the rental records before retrying\. Reference [0-9a-f]{12}\.$/,
    );
    expect(JSON.stringify(updates)).not.toContain(PRIVATE_DETAIL);
    await old();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
  });

  it('archives a vacant space and restores the same record', async () => {
    const before = await snapshot();
    await openVacantRoom();
    await tapAll('Room settings', 'Archive', 'Confirm');
    expect((await stored('rooms'))[1]).toEqual({ ...before.rooms[1], status: 'Archived' });
    await say('/portfolio');
    await tap('Example');
    expect(labels().join()).not.toContain('12E-R2');
    await tapAll('Archived', '12E-R2');
    expect(labels()).not.toContain('Move tenant in');
    await tapAll('Restore', 'Confirm');
    expect(await snapshot()).toEqual(before);
    expect(await saves()).toBe(2);
  });

  it('rejects a stale archive review if someone booked the room', async () => {
    await openVacantRoom();
    await tapAll('Room settings', 'Archive');
    await sql("UPDATE tenancies SET room_id='recV' WHERE id='recL'").run();
    const before = await snapshot();
    await tap('Confirm');
    expect(last().text).toContain('This space is occupied, reserved or unavailable.');
    expect(await snapshot()).toEqual(before);
  });

  it('offers no move-in or archive for a room in Maintenance, and refuses an archive reviewed before it', async () => {
    await openVacantRoom();
    button('Move tenant in');
    await tapAll('Room settings', 'Archive');
    await sql("UPDATE rooms SET status='Maintenance' WHERE id='recV'").run();
    const before = await snapshot();
    await tap('Confirm');
    expect(last().text).toContain('This space is occupied, reserved or unavailable.');
    await say('/cancel');
    await openVacantRoom();
    expect(last().text).toContain('Maintenance');
    expect(labels()).not.toContain('Move tenant in');
    await tap('Room settings');
    expect(labels()).toEqual(['Edit code', 'Edit default rent', '‹ Back']);
    expect(await snapshot()).toEqual(before);
  });

  it('hands off into the existing private move-in flow for the selected room', async () => {
    const before = await snapshot();
    await openVacantRoom();
    await tap('Move tenant in');
    expect(await readSession()).toMatchObject({
      flow: 'movein',
      roomId: 'recV',
      privateChatId: USER_ID,
      step: 'mi_enter_name',
    });
    expect(await snapshot()).toEqual(before);
  });

  it('schedules, adjusts, restores and cancels while preserving the baseline and bill ID', async () => {
    const before = await records();
    const billWith = (amount_cents: number) => [{ ...before.charges[0], amount_cents }];
    await reviewRentFromDue();
    await tap('Confirm');
    expect(await stored('charges')).toEqual(billWith(95_000));
    await openAlex();
    await tapAll('Adjust one bill', '950');
    await say('850');
    await say('Discount');
    await tap('Confirm');
    expect(await stored('charges')).toEqual(billWith(85_000));
    await openAlex();
    await tapAll('Adjust one bill', '850', 'Restore');
    await say('Corrected');
    await tap('Confirm');
    expect(await stored('charges')).toEqual(billWith(95_000));
    await openAlex();
    await tapAll('Rent changes', 'Ongoing', 'Cancel scheduled', 'Confirm');
    const decision = { tenancy_id: 'recL', effective_date: due };
    expect(await records()).toEqual({
      ...before,
      rent_changes: [
        { ...decision, kind: 'Ongoing', charge_id: null, previous_cents: 90_000, new_cents: 95_000, reason: null },
        {
          ...decision, kind: 'One-off', charge_id: 'recC', previous_cents: 95_000, new_cents: 85_000,
          reason: 'Discount',
        },
        {
          ...decision, kind: 'Restore', charge_id: 'recC', previous_cents: 85_000, new_cents: 95_000,
          reason: 'Corrected',
        },
        { ...decision, kind: 'Cancel', charge_id: null, previous_cents: 95_000, new_cents: 90_000, reason: null },
      ].map((row) => expect.objectContaining(row)),
    });
    const times = (await stored('rent_changes')).map((row) => String(row.created_at));
    expect(new Set(times).size).toBe(4);
    expect(times).toEqual([...times].sort());
  });

  it('uses the newest decision by time, even when an older one was stored after it', async () => {
    await insert(
      'rent_changes',
      { ...ongoing, id: 'recNewer', new_cents: 97_000, created_at: '2026-12-02T00:00:00.000Z' },
      ongoing,
    );
    await sql("UPDATE charges SET amount_cents=97000 WHERE id='recC'").run();
    await openAlex();
    expect(last().text).toContain('Current monthly rent · $900.00');
    expect(last().text).toContain('From 1 Jan 2027 · $970.00');
  });

  it('refuses to price two decisions for the same date that share a timestamp', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await insert('rent_changes', ongoing, { ...ongoing, id: 'recTie', new_cents: 97_000 });
    const before = await snapshot();
    await say('/portfolio');
    await tap('Example');
    expect(last().text).toContain('Could not complete this step.');
    expect(last().text).not.toMatch(/950|970/);
    expect(loggedText(errors)).toContain('portfolio');
    expect(await snapshot()).toEqual(before);
  });

  it('accepts a bill decision and a schedule decision at the same moment, and restores before repricing', async () => {
    await insert('rent_changes', ongoing, oneOff);
    await sql("UPDATE charges SET amount_cents=85000 WHERE id='recC'").run();
    const before = await snapshot();
    await openAlex();
    expect(last().text).toContain('From 1 Jan 2027 · $950.00');
    await tap('Change rent');
    await tap('1 Jan 2027');
    await say('990');
    await tap('Skip');
    expect(last().text).toContain(`Restore the one-off adjustment for ${due} first.`);
    expect(await snapshot()).toEqual(before);
  });

  it('blocks an adjustment if a payment appeared after review', async () => {
    await reviewDiscount();
    await insert('payments', { id: 'recPaid', label: 'Part', charge_id: 'recC', amount_cents: 40_000 });
    const before = await snapshot();
    await tap('Confirm');
    expect(last().text).toContain(`${due} is protected. Only unpaid regular rent can change.`);
    expect(await snapshot()).toEqual(before);
    expect(await saves()).toBe(0);
  });

  it('saves nothing if a payment lands between the final check and the save', async () => {
    await reviewDiscount();
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
      await insert('payments', { id: 'recPaid', label: 'Part', charge_id: 'recC', amount_cents: 40_000 });
      return batch(statements);
    });
    await tap('Confirm');
    expect(last().text).toBe('Nothing was saved. Open /portfolio to review the records again.');
    expect(await stored('rent_changes')).toEqual([]);
    expect(await stored('charges')).toEqual([
      expect.objectContaining({ amount_cents: 90_000, paid_cents: 40_000 }),
    ]);
    expect(await saves()).toBe(0);
  });

  it.each([40_000, 90_000])('never offers or reprices a bill with %i cents already paid', async (paid) => {
    await insert('payments', { id: 'recPaid', label: 'Paid', charge_id: 'recC', amount_cents: paid });
    const before = await snapshot();
    await openAlex();
    await tap('Adjust one bill');
    expect(last().text).toContain('No eligible unpaid rent bills.');
    expect(labels()).toEqual(['‹ Back', 'Cancel']);
    await say('/cancel');
    await reviewRentFromDue();
    expect(last().text).toContain(`${due} is protected. Only unpaid regular rent can change.`);
    expect(await snapshot()).toEqual(before);
  });

  it('saves neither the rent decision nor the new amount when the bill update is refused', async () => {
    await reviewRentFromDue();
    const before = await snapshot();
    await rejectWrites('charges', 'UPDATE');
    await tap('Confirm');
    expect(last().text).toBe('Nothing was saved. Open /portfolio to review the records again.');
    expect(await snapshot()).toEqual(before);
    expect(await saves()).toBe(0);
  });

  it('saves once when two Confirm taps reach the lock together', async () => {
    await say('/portfolio');
    await tap('Add property');
    await say('27 Sample Rd');
    await tap('By room');
    const lock = testEnv.CONFIRM_LOCK;
    let arrived = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => { open = resolve; });
    settings = {
      ...settings,
      CONFIRM_LOCK: {
        idFromName: (name: string) => lock.idFromName(name),
        get: (id: DurableObjectId) => ({
          isClaimed: (opId: string) => lock.get(id).isClaimed(opId),
          async claim(opId: string) {
            if (++arrived === 2) open();
            await both;
            return lock.get(id).claim(opId);
          },
        }),
      } as unknown as Env['CONFIRM_LOCK'],
    };
    const confirm = hold('Save property');
    const seen = updates.length;
    await Promise.all([confirm(), confirm()]);
    const replies = updates.slice(seen).flatMap((x) => (x.text ? [String(x.text)] : []));
    expect(replies.sort()).toEqual([
      expect.stringContaining('Saved · Add 27 Sample Rd'),
      expect.stringContaining('This save is already in progress or finished.'),
    ]);
    expect((await stored('properties')).map((row) => row.name)).toEqual(['12 Example St', '27 Sample Rd']);
    expect(await saves()).toBe(1);
  });
});

it('points to the records when a used Confirm still finds its old session', async () => {
  await say('/portfolio');
  await tap('Add property');
  await say('27 Sample Rd');
  await tap('By room');
  const confirm = hold('Save property');
  const session = await readSession();
  await confirm();
  const saved = await snapshot();
  expect(saved.properties).toHaveLength(2);
  await seedSession(session);

  await confirm();

  expect(last()).toMatchObject({
    method: 'sendMessage',
    text: 'This save is already in progress or finished. Check the rental records before trying again.',
  });
  expect(await snapshot()).toEqual(saved);
  expect(await readSession()).toEqual(session);
});

it('does not save a payment when a previously displayed balance changes', async () => {
  const before = await snapshot();
  await seedSession({
    flow: 'pay',
    step: 'confirm',
    opId: '0123456789ab',
    chargeId: 'recC',
    tenancyId: 'recL',
    tenancyLabel: '12E-R1 Alex',
    tenantId: 'recA',
    tenantName: 'Alex',
    chargeLabel: 'January rent',
    chargeBalance: 950,
    amount: 950,
    date: today,
    method: 'Cash',
  });
  await send(callbackUpdate(++seq, 'confirm:yes:0123456789ab'));
  expect(await snapshot()).toEqual(before);
  expect(last().text).toBe('This bill changed. Nothing was saved. Use /pay to review the current balance.');
});

it('preserves the move-out picker even though its step is idle', async () => {
  const state = { flow: 'moveout', step: 'idle', choices: {} };
  await seedSession(state);
  await say('/portfolio');
  expect(await readSession()).toEqual(state);
});

it('retains valid amount and reason while editing the same bill and invalidates the old review', async () => {
  const before = await snapshot();
  await reviewDiscount();
  const old = button('Confirm');
  const confirmOld = hold('Confirm');
  await tapAll('Edit', 'Adjust amount', '850', 'Discount');
  expect(button('Confirm')).not.toBe(old);
  await confirmOld();
  expect(updates.at(-1).text).toContain('expired');
  expect(await snapshot()).toEqual(before);
});

it('paginates duplicate labels, distinguishes them and refuses expired taps', async () => {
  for (let i = 0; i < 9; i++) await insert('properties', { id: 'recSame' + i, name: 'Same', mode: 'By unit' });
  const before = await snapshot();
  await say('/portfolio');
  const first = labels();
  await tap('Next');
  const second = labels();
  expect(new Set(second).size).toBe(second.length);
  const properties = [...first, ...second].filter((label) => /Same|Example/.test(label));
  expect(properties).toHaveLength(10);
  expect(new Set(properties).size).toBe(10);
  const old = hold('Previous');
  await testEnv.SESSION_KV.delete('session:' + USER_ID);
  await old();
  expect(updates.at(-1).text).toContain('expired');
  expect(await snapshot()).toEqual(before);
});

it('keeps the private restriction during the move-in handoff including misaddressed commands', async () => {
  await openVacantRoom();
  await tap('Move tenant in');
  const before = await readSession();
  for (const text of ['Alex', '/cancel', '/help@another_bot']) await sayInGroup(text);
  await say('/unknown');
  expect(before.flow).toBe('movein');
  expect(await readSession()).toEqual(before);
});

it('finishes a missing whole-property space without recreating the property', async () => {
  await insert('properties', { id: 'recFlat', name: 'Flat', mode: 'Entire property' });
  const before = await snapshot();
  await say('/portfolio');
  await tapAll('Flat', 'Add space', 'Use FLAT');
  await say('900');
  await tap('Save space');
  expect(await snapshot()).toEqual({
    ...before,
    rooms: [
      ...before.rooms,
      expect.objectContaining({ code: 'FLAT', property_id: 'recFlat', default_cents: 90_000, status: 'Vacant' }),
    ],
  });
  await tap('Finish');
  button('Edit property');
});

it('saves edits independently and rejects duplicates including archived codes', async () => {
  await sql("UPDATE rooms SET status='Archived' WHERE id='recR'").run();
  const before = await snapshot();
  await say('/portfolio');
  await tapAll('Example', 'Edit property');
  await say('New label');
  await tapAll('Confirm', 'Finish', '12E-R2', 'Room settings', 'Edit code');
  await say('12e-r1');
  expect(last().text).toMatch(/in use/);
  await say('NEW2');
  await tapAll('Confirm', 'Finish', 'NEW2', 'Room settings', 'Edit default');
  await say('888.25');
  await tap('Confirm');
  expect(await snapshot()).toEqual({
    ...before,
    properties: [{ ...before.properties[0], name: 'New label' }],
    rooms: [before.rooms[0], { ...before.rooms[1], code: 'NEW2', default_cents: 88_825 }],
  });
  expect(await saves()).toBe(3);
});

it('returns to rental mode from a whole-property code and supports units', async () => {
  const before = await snapshot();
  await say('/portfolio');
  await tap('Add property');
  await say('New');
  await tapAll('Entire property', 'Back', 'By unit', 'Save property', 'Add unit');
  button('Use NEW-U1');
  expect(await snapshot()).toEqual({
    ...before,
    properties: [...before.properties, expect.objectContaining({ name: 'New', mode: 'By unit' })],
  });
});

it('requires another rent review after a same-name renter relink', async () => {
  await reviewDiscount();
  await relinkToSameName();
  const before = await snapshot();
  await tap('Confirm');
  expect(last().text).toContain('Review again');
  expect(await snapshot()).toEqual(before);
});

it('cannot treat a rent bill as a missing period, because the database refuses to unlink or repeat it', async () => {
  await insert('tenancies', { ...lease, id: 'recSecond', room_id: 'recV' });
  const before = await snapshot();
  await expect(sql("UPDATE charges SET tenancy_id=NULL WHERE id='recC'").run()).rejects.toThrow(/NOT NULL/);
  await expect(sql("UPDATE charges SET tenancy_id='recSecond' WHERE id='recC'").run()).rejects.toThrow(
    /immutable bill owner/,
  );
  await expect(insert('charges', { ...bill, id: 'recLoose', tenancy_id: null })).rejects.toThrow(/NOT NULL/);
  await expect(insert('charges', { ...bill, id: 'recBroken', tenancy_id: 'recGone' })).rejects.toThrow(
    /FOREIGN KEY/,
  );
  await expect(insert('charges', { ...bill, id: 'recTwin' })).rejects.toThrow(/UNIQUE/);
  expect(await snapshot()).toEqual(before);
});

it.each(['mi', 'mo'])('rejects stale %s cancellation without erasing a newer review', async (prefix) => {
  const state = {
    flow: prefix === 'mi' ? 'movein' : 'moveout',
    step: prefix + '_confirm',
    opId: '123456789abc',
  };
  await seedSession(state);
  await send(callbackUpdate(++seq, prefix + ':cancel'));
  await send(callbackUpdate(++seq, prefix + ':cancel:aaaaaaaaaaaa'));
  expect(await readSession()).toEqual(state);
  expect(updates.length).toBeGreaterThan(0);
  expect(updates.every((x) => x.method !== 'editMessageText')).toBe(true);
});

it.each([true, false])(
  'checks linked identity before recording a partial receipt (relinked %s)',
  async (relink) => {
    await say('/pay');
    await tapAll('Alex', 'January');
    await say('300');
    await tapAll('Cash', 'Today');
    if (relink) await relinkToSameName();
    const before = await records();
    await tap('Confirm');
    if (relink) {
      expect(await records()).toEqual(before);
      expect(last().text).toBe('The linked renter or agreement changed. Nothing was saved. Review it with /pay.');
      return;
    }
    expect(await records()).toEqual({
      ...before,
      charges: [{ ...before.charges[0], paid_cents: 30_000 }],
      payments: [
        expect.objectContaining({
          amount_cents: 30_000,
          charge_id: 'recC',
          label: expect.stringMatching(/^Alex /),
          method: 'Cash',
          paid_date: today,
        }),
      ],
    });
  },
);

it('keeps two independent saves, suggests the next code and discards only the unfinished room', async () => {
  const before = await snapshot();
  await say('/portfolio');
  await tap('Add property');
  await say('27 Sample Rd');
  await tapAll('By room', 'Save property', 'Add room', 'Use 27S-R1');
  await say('850');
  await tapAll('Save room', 'Add another', 'Use 27S-R2');
  await say('860');
  await tapAll('Save room', 'Add another', 'Use 27S-R3', 'Cancel');
  button('27S-R1');
  button('27S-R2');
  const after = await snapshot();
  expect(after.properties.slice(1)).toEqual([expect.objectContaining({ name: '27 Sample Rd' })]);
  const property_id = after.properties[1].id;
  expect(after).toEqual({
    ...before,
    properties: after.properties,
    rooms: [
      ...before.rooms,
      expect.objectContaining({ code: '27S-R1', default_cents: 85_000, property_id }),
      expect.objectContaining({ code: '27S-R2', default_cents: 86_000, property_id }),
    ],
  });
  expect(await saves()).toBe(3);
});

it('shows a former agreement and linked receipt without rent edit actions', async () => {
  await sql("UPDATE tenancies SET start_date='2020-01-01', end_date='2021-01-01' WHERE id='recL'").run();
  await sql("UPDATE charges SET period='2021-01', due_date='2021-01-01' WHERE id='recC'").run();
  await insert('payments', {
    id: 'recPaid', label: 'Receipt', charge_id: 'recC', amount_cents: 10_000, paid_date: '2021-01-01',
  });
  const before = await snapshot();
  await openAlex();
  await tapAll('Former tenancies', 'Alex');
  expect(last().text).toContain('Last monthly rent');
  expect(JSON.stringify(last())).not.toMatch(/Change rent|Adjust one bill/);
  await tap('Tenancy records');
  expect(last().text).toContain('$800.00 left of $900.00');
  expect(last().text).toContain('Received $100.00 · 2021-01-01');
  expect(await snapshot()).toEqual(before);
});

it.each([
  { on: '2026-12-09', dueDay: 9, created: ['2026-12-09'] },
  { on: '2026-12-15', dueDay: 15, created: ['2026-12-15', '2027-01-15'] },
])(
  'creates only the missing rent explicitly reviewed inside the normal horizon (on $on)',
  async ({ on, dueDay, created }) => {
    setClock(on);
    await insert('rooms', { id: 'recEmpty', code: '12E-R3', property_id: 'recP', status: 'Occupied' });
    await insert('tenants', { id: 'recSam', name: 'Sam' });
    await insert('tenancies', {
      ...lease, id: 'recSamLease', label: '12E-R3 Sam', room_id: 'recEmpty', tenant_id: 'recSam',
      start_date: '2020-01-01', end_date: '2027-02-20', due_day: dueDay,
    });
    const before = await records();
    await say('/portfolio');
    await tapAll('Example', '12E-R3', 'Change rent', '$900');
    await say('970');
    await tap('Skip');
    expect(last().text.match(/Create missing rent/g)).toHaveLength(created.length);
    expect(await records()).toEqual(before);
    await tap('Confirm');
    expect(await records()).toEqual({
      ...before,
      charges: [
        ...before.charges,
        ...created.map((due_date) =>
          expect.objectContaining({
            tenancy_id: 'recSamLease', kind: 'Rent', period: due_date.slice(0, 7), due_date, amount_cents: 97_000,
          }),
        ),
      ],
      rent_changes: [
        expect.objectContaining({ tenancy_id: 'recSamLease', kind: 'Ongoing', effective_date: on, new_cents: 97_000 }),
      ],
    });
  },
);

it('refuses an oversized review before appending history', async () => {
  await insert(
    'charges',
    { ...bill, id: 'recExtra1', period: '2027-02', due_date: '2027-02-01' },
    { ...bill, id: 'recExtra2', period: '2027-03', due_date: '2027-03-01' },
  );
  const before = await snapshot();
  await reviewRentFromDue();
  await tap('Confirm');
  expect(last().text).toContain('too many writes');
  expect(await snapshot()).toEqual(before);
});

it.each(['after commit', 'before commit'] as const)(
  'does not replay a duplicate-label create when the database reply is lost %s',
  async (moment) => {
    await say('/portfolio');
    await tap('Add property');
    await say('12 Example St');
    await tap('By room');
    expect(last().text).toContain('already uses');
    const old = hold('Save separate');
    const batch = loseBatch(moment);
    await tap('Save separate');
    const saved = moment === 'after commit';
    expect(last().text).toContain(saved ? 'Saved · Add 12 Example St' : 'Save status uncertain.');
    expect(JSON.stringify(updates)).not.toContain(PRIVATE_DETAIL);
    await old();
    expect(updates.at(-1).text).toContain('expired');
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await stored('properties')).toHaveLength(saved ? 2 : 1);
    expect(await saves()).toBe(saved ? 1 : 0);
  },
);

it('rejects delayed text and a failed confirmation claim without losing the draft', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const before = await snapshot();
  await say('/portfolio');
  await tap('Add property');
  const { portfolio } = await readSession();
  const delayedUpdate = messageUpdate(++seq, 'Delayed name') as any;
  delayedUpdate.update_id = portfolio.lastUpdate;
  await send(delayedUpdate);
  const delayedMessage = messageUpdate(++seq, 'Delayed name') as any;
  delayedMessage.message.message_id = portfolio.promptId;
  await send(delayedMessage);
  expect((await readSession()).portfolio).toEqual(portfolio);
  await say('New place');
  await tap('By room');
  const session = await readSession();
  settings = {
    ...settings,
    CONFIRM_LOCK: {
      idFromName() {
        throw Error('unavailable');
      },
    } as unknown as Env['CONFIRM_LOCK'],
  };
  await tap('Save property');
  expect(last().text).toContain('Nothing was written');
  expect(loggedText(errors)).toContain('claim Confirm');
  expect(await readSession()).toEqual(session);
  expect(await snapshot()).toEqual(before);
});
