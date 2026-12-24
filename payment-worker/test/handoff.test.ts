import {comparison,type Env} from './airtable';
import { TABLES } from '@rent/airtable-client';
import { planMoveInCharges } from '@rent/tenancy';
import type { Context } from 'grammy';
import type { Update } from 'grammy/types';
import { markUpdateStart } from '../src/budget';
import { startMoveInForRoom } from '../src/movein';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBot } from '../src/bot';
import type { WizardSession } from '../src/types';

const today = '2026-03-16';
const start = '2026-01-20';
const opId = '123456789abc';
const review: WizardSession = {
  flow: 'movein', step: 'mi_confirm', roomId: 'recR1', roomCode: 'A', tenantName: 'Alex',
  startDate: start, monthlyRent: 1200, firstOption: 'regular', firstAmount: 1200, bond: 1200, opId,
  plannedCharges: planMoveInCharges({
    startDate: start, todayUtc: today, monthlyRent: 1200, option: 'regular', firstAmount: 1200,
  }),
};
const room = { id: 'recR1', fields: { Code: 'A', Status: 'Vacant', Property: ['recP1'], 'Default Rent': 1200 } };
const property = { id: 'recP1', fields: { Name: 'Main', 'Rental Mode': 'By room' } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(today + 'T01:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function harness(enabled = true) {
  const state = {
    session: undefined as WizardSession | undefined,
    history: [] as WizardSession[],
    readMs: 0, writeMs: 0, failAt: 0, retryPatch: false, paginate: false,
    writes: [] as { method: string; table: string; fields: object }[],
    replies: [] as { text?: string; reply_markup?: unknown }[],
    tables: {
      [TABLES.ROOMS]: [structuredClone(room)], tbl11111111111111: [property], [TABLES.TENANCIES]: [],
      [TABLES.TENANTS]: [], [TABLES.CHARGES]: [],
    } as Record<string, {id: string; fields: Record<string, unknown>}[]>,
  };
  const claim = vi.fn(async () => true);
  const env = comparison({
    TELEGRAM_BOT_TOKEN: 'test:bot:token', AUTHORIZED_USER_ID: '1', AIRTABLE_BASE_ID: 'appTEST',
    PORTFOLIO_ENABLED: enabled ? 'true' : undefined, PROPERTIES_TABLE_ID: enabled ? 'tbl11111111111111' : undefined, RENT_CHANGES_TABLE_ID: enabled ? 'tbl22222222222222' : undefined,
    SESSION_KV: {
      get: async () => JSON.stringify(state.session) ?? null,
      put: async (_: string, value: string) => { state.session = JSON.parse(value); state.history.push(JSON.parse(value)); },
      delete: async () => { state.session = undefined; },
    },
    CONFIRM_LOCK: { idFromName: String, get: () => ({ claim }) },
  } as unknown as Env);
  vi.stubGlobal('fetch', async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    if (url.hostname === 'api.telegram.org') {
      state.replies.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: true });
    }
    const table = url.pathname.split('/')[3]!;
    const method = init.method ?? 'GET';
    const ms = method === 'GET' ? state.readMs : state.writeMs;
    if (ms) await new Promise(resolve => setTimeout(resolve, ms));
    if (method === 'GET') {
      if (state.paginate && !url.searchParams.has('offset')) return Response.json({ records: [], offset: 'next' });
      return Response.json({ records: state.tables[table] });
    }
    const fields = JSON.parse(String(init.body)).fields;
    state.writes.push({ method, table, fields });
    if (state.writes.length === state.failAt) return new Response('', { status: 422 });
    if (state.retryPatch && method === 'PATCH' && state.writes.filter(w => w.method === 'PATCH').length < 3) {
      return new Response('', { status: 503 });
    }
    return Response.json({ id: url.pathname.split('/')[4] ?? 'recSaved' + state.writes.length, fields: { Code: 'A', Label: 'Agreement', ...fields } });
  });
  const bot = createBot(env);
  let id = 0;
  async function send(value: string, button = true) {
    const from = { id: 1, is_bot: false, first_name: 'Owner' };
    const message = { message_id: ++id, date: 0, chat: { id: 1, type: 'private' }, from };
    const update = button
      ? { callback_query: { id: String(id), chat_instance: '1', from, message, data: value } }
      : { message: { ...message, text: value, entities: value.startsWith('/')
        ? [{ type: 'bot_command', offset: 0, length: value.length }] : [] } };
    const handled = bot.handleUpdate({ update_id: id, ...update } as Update);
    await vi.runAllTimersAsync();
    await handled;
    return state.replies.at(-1)?.text;
  }
  return { state, claim, send, env };
}

it('measures the legacy maximum through the bot, including two failed PATCH attempts and backoff', async () => {
  const { state, send } = harness(false);
  state.session = review;
  state.writeMs = 3990;
  state.retryPatch = true;
  const before = Date.now();
  expect(await send('mi:confirm:' + opId)).toContain('Move-in saved');
  expect(state.writes.map(w => w.method)).toEqual([...Array(6).fill('POST'), 'PATCH', 'PATCH', 'PATCH', 'POST']);
  expect(Date.now() - before).toBe(40900);
});

const outgoing = {
  id: 'recOld', fields: { Label: 'Old code Pat', Room: ['recR1'], 'Start Date': '2025-01-01', 'End Date': start, Balance: 400 },
};

it('uses current room details on a direct pick, and distinguishes duplicate people by record', async () => {
  const { state, send } = harness();
  await send('/movein', false);
  state.tables[TABLES.ROOMS]![0]!.fields.Code = 'Renamed';
  expect(await send('mi:r:recR1')).toContain('Renamed');
  state.tables[TABLES.TENANTS] = ['n1', 'n2'].map(id => ({ id, fields: { Name: 'Alex' } }));
  const prompt = await send('Alex', false);
  expect(prompt).toContain('/n1');
  expect(prompt).toContain('/n2');
  await send('mi:tenant:id:n3');
  expect(state.session?.step).toBe('mi_choose_tenant');
  await send('mi:tenant:id:n2');
  expect(state.session).toMatchObject({ tenantId: 'n2', step: 'mi_enter_rent', defaultRent: 1200 });
});

it.each(['Maintenance', 'Archived'])('rejects a stale handover for %s', async status => {
  const { state, send } = harness();
  state.tables[TABLES.ROOMS]![0]!.fields.Status = status;
  await send('mi:r:recR1');
  expect(state.session?.step).not.toBe('mi_enter_name');
});

it('blocks an open reservation, and withdraws confirmation when one appears after review', async () => {
  const { state, send, claim } = harness();
  state.session = { ...review, step: 'mi_enter_bond' };
  await send('mi:bond:suggested');
  const confirm = state.session.opId;
  state.tables[TABLES.TENANCIES] = [{ id: 'future', fields: {
    Label: 'Reserved', Room: ['recR1'], 'Start Date': '2027-01-01',
  } }];
  await send('mi:confirm:' + confirm);
  expect(claim).not.toHaveBeenCalled();
  expect(state.writes).toEqual([]);
  await send('mi:r:recR1');
  expect(state.session?.step).not.toBe('mi_enter_name');
});

it('requires fresh review for a changed gap, then preserves previous debt on same-day handover', async () => {
  const { state, send, claim } = harness();
  state.tables[TABLES.TENANCIES] = [{ ...outgoing, fields: { ...outgoing.fields, 'End Date': '2026-01-10' } }];
  state.session = { ...review, step: 'mi_enter_bond' };
  expect(await send('mi:bond:suggested')).toContain('9 full vacant days');
  const first = state.session.opId;
  state.tables[TABLES.TENANCIES] = [outgoing];
  const changed = await send('mi:confirm:' + first);
  expect(changed).toContain('0 full vacant days');
  expect(changed).toMatch(/overlapping rent/i);
  expect(claim).not.toHaveBeenCalled();
  expect(state.session.opId).not.toBe(first);
  state.readMs = 450;
  state.paginate = true;
  state.writeMs = 3990;
  state.retryPatch = true;
  const before = Date.now();
  expect(await send('mi:confirm:' + state.session.opId)).toContain('Move-in saved');
  expect(Date.now() - before).toBe(41800);
  expect(state.writes.filter(w => w.method === 'PATCH').every(w => w.table === TABLES.ROOMS)).toBe(true);
  expect(state.writes.filter(w => w.table === TABLES.CHARGES)).toHaveLength(5);
});

it('leaves the review retryable when a second read page consumes the last second', async () => {
  const { state, send, claim } = harness();
  state.session = { ...review, step: 'mi_enter_bond' };
  await send('mi:bond:suggested');
  state.readMs = 501;
  state.paginate = true;
  expect(await send('mi:confirm:' + state.session.opId)).toMatch(/time/i);
  expect(state.session.step).toBe('mi_confirm');
  expect(claim).not.toHaveBeenCalled();
  expect(state.writes).toEqual([]);
});

it('keeps a vacant room vacant for a future reservation', async () => {
  const { state, send } = harness();
  state.session = { ...review, step: 'mi_enter_bond', startDate: '2026-04-01' };
  await send('mi:bond:none');
  await send('mi:confirm:' + state.session.opId);
  expect(state.writes.some(w => w.table === TABLES.TENANCIES)).toBe(true);
  expect(state.writes.filter(w => w.table === TABLES.ROOMS)).toEqual([]);
});

it('uses the linked room on move-out, preserves Maintenance, and keeps the later-bill warning', async () => {
  const { state, send } = harness();
  state.tables[TABLES.ROOMS]![0]!.fields.Status = 'Maintenance';
  state.tables[TABLES.TENANCIES] = [{ ...outgoing, fields: { ...outgoing.fields, 'End Date': '2026-05-01' } }];
  state.tables[TABLES.CHARGES] = [{ id: 'bill', fields: {
    Label: 'Later rent', Tenancy: ['recOld'], 'Due Date': '2026-04-01', Status: 'Due', Balance: 1200,
  } }];
  await send('/moveout', false);
  await send('mo:t:recOld');
  const prompt = await send('mo:d:today');
  expect(prompt).toContain('Later rent');
  expect(prompt).toContain('Maintenance');
  expect(state.session?.roomCode).toBe('A');
  await send('mo:confirm:' + state.session?.opId);
  expect(state.writes.map(w => w.table)).toEqual([TABLES.TENANCIES]);
  expect(JSON.stringify(state.replies.at(-1))).not.toContain('mi:r:');
});

function privateContext() {
  const ctx = {
    from: { id: 1 }, chat: { id: 1, type: 'private' }, reply: vi.fn(), editMessageText: vi.fn(),
  } as unknown as Context;
  markUpdateStart(ctx);
  return ctx;
}

const portfolio: WizardSession = {
  flow: 'portfolio', step: 'portfolio', privateChatId: 1,
  portfolio: { screen: 'room', roomId: 'recR1', propertyId: 'recP1', page: 0, nonce: 'test', buttons: [], lastUpdate: 0 },
};

it('keeps private ownership at every handoff step including duplicate matches, review and saving', async () => {
  const { state, send, env } = harness();
  state.session = portfolio;
  const ctx = privateContext();
  await startMoveInForRoom(ctx, env, 'recR1');
  expect(ctx.editMessageText).toHaveBeenCalledTimes(1);
  state.tables[TABLES.TENANTS] = ['recOne', 'recTwo'].map(id => ({ id, fields: { Name: 'Alex' } }));
  await send('Alex', false);
  await send('mi:tenant:id:recTwo');
  await send('mi:rent:default');
  await send('mi:s:today');
  await send('mi:f:regular');
  await send('mi:bond:none');
  expect(await send('mi:confirm:' + state.session?.opId)).toContain('Move-in saved');
  expect(state.history.map(s => s.step)).toEqual([
    'mi_enter_name', 'mi_choose_tenant', 'mi_enter_rent', 'mi_select_start',
    'mi_select_first', 'mi_enter_bond', 'mi_confirm', 'saving',
  ]);
  expect(state.history.every(s => s.privateChatId === 1)).toBe(true);
  expect(state.writes[0]?.fields).toMatchObject({ Tenant: ['recTwo'] });
  expect(state.session).toBeUndefined();
});

it('rejects a portfolio handoff if its session disappeared or the selected property changed', async () => {
  const { state, env } = harness();
  await startMoveInForRoom(privateContext(), env, 'recR1');
  expect(state.history).toEqual([]);
  state.session = { ...portfolio, portfolio: { ...portfolio.portfolio!, propertyId: 'recOther' } };
  await startMoveInForRoom(privateContext(), env, 'recR1');
  expect(state.history).toEqual([]);
});

it('rechecks move-out changes and rejects slow reads before two retried patches', async () => {
  const { state, send, claim } = harness();
  state.tables[TABLES.ROOMS]![0]!.fields.Status = 'Occupied';
  state.tables[TABLES.TENANCIES] = [{ ...outgoing, fields: { ...outgoing.fields, 'End Date': '2026-05-01' } }];
  await send('/moveout', false);
  await send('mo:t:recOld');
  await send('mo:d:today');
  const old = state.session?.opId;
  state.tables[TABLES.CHARGES] = [{ id: 'bill', fields: {
    Label: 'Later rent', Tenancy: ['recOld'], 'Due Date': '2026-04-01', Status: 'Due', Balance: 1200,
  } }];
  expect(await send('mo:confirm:' + old)).toContain('Later rent');
  expect(state.session?.opId).not.toBe(old);
  state.paginate = true;
  const original = globalThis.fetch;
  let retries = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes(TABLES.TENANCIES) && retries++ < 2) {
      await new Promise(resolve => setTimeout(resolve, 3900));
      return new Response('', { status: 503 });
    }
    return original(url, init);
  });
  state.readMs = 3700;
  expect(await send('mo:confirm:' + state.session?.opId)).toMatch(/time/i);
  expect(claim).not.toHaveBeenCalled();
  expect(state.writes).toEqual([]);
});

it('asks again if a matching renter appears before saving and pages all matches', async () => {
  const { state, send, claim } = harness();
  state.session = { ...review, step: 'mi_enter_bond' };
  await send('mi:bond:none');
  state.tables[TABLES.TENANTS] = Array.from({ length: 12 }, (_, i) => ({ id: 'recMatch' + i, fields: { Name: 'Alex' } }));
  await send('mi:confirm:' + state.session.opId);
  expect(claim).not.toHaveBeenCalled();
  expect(state.session.step).toBe('mi_choose_tenant');
  expect(JSON.stringify(state.replies.at(-1))).toContain('mi:matches:1');
  expect(await send('mi:matches:1')).toContain('recMatch11');
  await send('mi:tenant:id:recMatch11');
  expect(state.session.tenantId).toBe('recMatch11');
});

it('keeps renter and rent while correcting a conflicting start before review', async () => {
  const { state, send, claim } = harness();
  state.tables[TABLES.TENANCIES] = [{ ...outgoing, fields: { ...outgoing.fields, 'End Date': '2026-01-25' } }];
  state.session = { ...review, step: 'mi_enter_bond', privateChatId: 1 };
  expect(await send('mi:bond:none')).toContain('2026-01-25');
  expect(state.session).toMatchObject({ step: 'mi_select_start', privateChatId: 1, tenantName: 'Alex', monthlyRent: 1200 });
  expect(claim).not.toHaveBeenCalled();
});

it.each(['Archived', 'Maintenance'])('refuses a room that changed to %s after review', async status => {
  const { state, send, claim } = harness();
  state.session = { ...review, step: 'mi_enter_bond' };
  await send('mi:bond:none');
  state.tables[TABLES.ROOMS]![0]!.fields.Status = status;
  await send('mi:confirm:' + state.session.opId);
  expect(claim).not.toHaveBeenCalled();
  expect(state.writes).toEqual([]);
});

const saveOrder = [TABLES.TENANTS, TABLES.TENANCIES, ...Array<string>(4).fill(TABLES.CHARGES),
  TABLES.ROOMS, TABLES.CHARGES];

it.each(saveOrder.map((table, i) => [i + 1, table] as const))(
  'C05 C08 stops on write %i (%s) and reports only the successful prefix of a maximum move-in',
  async (step, table) => {
    const { state, send } = harness(false);
    state.session = review;
    state.failAt = step;
    const text = await send('mi:confirm:' + opId);
    expect(state.writes.map(w => w.table)).toEqual(saveOrder.slice(0, step));
    expect(state.writes.at(-1)!.table).toBe(table);
    expect(text).toContain('HTTP 422');
    expect(text).not.toContain('Move-in saved');
    const expectedIds = saveOrder.slice(0, step - 1).map((name, i) =>
      name === TABLES.ROOMS ? 'recR1' : 'recSaved' + (i + 1));
    const linked = Array.from(text?.matchAll(/\/(rec\w+)\)/g) ?? [], m => m[1]);
    expect(linked).toEqual(expectedIds);
    const periods = ['2026-01', '2026-02', '2026-03', '2026-04'];
    for (const [index, period] of periods.entries()) {
      if (index + 3 <= step) expect(state.writes[index + 2]?.fields).toMatchObject({
        Period: period, Tenancy: ['recSaved2'], Amount: 1200,
      });
    }
    if (step === 1) expect(text).toContain('Nothing was changed');
    else {
      const remaining = text?.split('Still to do:')[1];
      expect(remaining?.match(/• /g)).toHaveLength(9 - step);
      expect(remaining).toContain('bond charge');
      for (const [index, period] of periods.entries()) {
        expect(remaining?.includes(period + ' rent charge')).toBe(index + 3 >= step);
      }
    }
    expect(state.session).toBeUndefined();
    await send('mi:confirm:' + opId);
    expect(state.writes).toHaveLength(step);
  },
);
