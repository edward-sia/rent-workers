import { matches } from '../../../packages/database/test/fixture-filter';
import { localRental } from './local-rental';
import type { Capture } from './parity';
import { expect, vi } from 'vitest';
import worker from '../../src/index';
import {
  AIRTABLE_ORIGIN,
  TELEGRAM_ORIGIN,
  CHARGES,
  PAYMENTS,
  ROOMS,
  TENANCIES,
  TENANTS,
  SECRET,
  USER_ID,
  callbackUpdate,
  messageUpdate,
  testEnv,
} from './helpers';

import { CHANGES, PROPERTIES, order, startingRecords } from '../../../packages/database/test/records';
export { CHANGES, PROPERTIES };
const discord = 'https://discord.invalid';
const today = '2026-12-09';

type Fields = Record<string, string | number | string[] | undefined>;
type Row = { id: string; fields: Fields; createdTime?: string };
type Button = { text: string; callback_data: string };
type TelegramMessage = {
  chat_id: number;
  message_id?: number;
  text: string;
  reply_markup?: string | { inline_keyboard: Button[][] };
};

// Remove artificial Airtable/KV spacing only for functional journeys. Timing tests keep their own clocks.
export function useWalkthroughClock() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(today + 'T01:00:00Z') });
  const timer = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    timer(fn, ms === 210 || ms === 1050 ? 0 : ms, ...args),
  );
}

export function walkthrough(source?: Awaited<ReturnType<typeof localRental>> | 'd1', capture?: Capture) {
  let local = source === 'd1' ? undefined : source;
  const env = {
    ...testEnv,
    ...(source ? { rentalStore: () => local!.create() } : {}),
    PORTFOLIO_ENABLED: 'true',
    PROPERTIES_TABLE_ID: source ? undefined : PROPERTIES,
    RENT_CHANGES_TABLE_ID: source ? undefined : CHANGES,
    RUN_TOKEN: 'test-only',
    DISCORD_WEBHOOK_URL: discord + '/summary',
  };
  const tables = local?.tables ?? startingRecords();
  const writes: string[] = [];
  const errors: string[] = [];
  const deliveries: unknown[] = [];
  let previousWrites = 0;
  function checkpoint(input: string) {
    capture?.(
      { input, records: tables, writes: writes.slice(previousWrites), deliveries: deliveries.splice(0) },
      original,
    );
    previousWrites = writes.length;
  }
  let lastUpdate: object | undefined;
  let rejectRoom = false;
  let lostResponseTable: string | undefined;
  let summaries = 0;
  let sequence = 100;
  let screen: { id: number; text: string; buttons: Button[] } = { id: 0, text: '', buttons: [] };
  const linked = (table: string, field: string, id: string) =>
    tables[table]!.filter((r) => Array.isArray(r.fields[field]) && r.fields[field].includes(id));

  // Derive balances independently from actual links and amounts sent by the bot.
  function recalculate() {
    for (const p of tables[PROPERTIES]!) p.fields.Rooms = linked(ROOMS, 'Property', p.id).map((r) => r.id);
    const byBill = new Map<string, Row[]>();
    for (const receipt of tables[PAYMENTS]!) {
      for (const id of receipt.fields.Charge as string[]) {
        const receipts = byBill.get(id) ?? [];
        receipts.push(receipt);
        byBill.set(id, receipts);
      }
    }
    for (const bill of tables[CHARGES]!) {
      const payments = byBill.get(bill.id) ?? [];
      const paid = payments.reduce((sum, r) => sum + Number(r.fields.Amount), 0);
      const balance = Number(bill.fields.Amount) - paid;
      Object.assign(bill.fields, {
        Payments: payments.map((r) => r.id),
        'Amount Paid': paid,
        Balance: balance,
        Status:
          balance === 0
            ? 'Paid'
            : String(bill.fields['Due Date']) < today
              ? 'Overdue'
              : paid
                ? 'Partial'
                : 'Due',
        'Rent Changes': linked(CHANGES, 'Charge', bill.id).map((r) => r.id),
      });
    }
    for (const lease of tables[TENANCIES]!) {
      const bills = linked(CHARGES, 'Tenancy', lease.id);
      lease.fields.Charges = bills.map((r) => r.id);
      lease.fields.Balance = bills.reduce((sum, r) => sum + Number(r.fields.Balance), 0);
      lease.fields['Rent Changes'] = linked(CHANGES, 'Tenancy', lease.id).map((r) => r.id);
    }
  }
  if (!local) {
    for (const rows of Object.values(tables))
      for (const row of rows) row.createdTime ??= '2026-12-01T00:00:00.000Z';
    recalculate();
  }
  let original = structuredClone(tables);
  const added = (table: string) => tables[table]!.slice(original[table]!.length);
  const row = (table: string) => {
    const record = added(table)[0];
    if (!record) throw new Error('Missing new record in ' + table);
    return record;
  };

  function airtable(url: URL, method: string, fields?: Fields) {
    const [, version, base, table, id] = url.pathname.split('/');
    if (version !== 'v0' || base !== env.AIRTABLE_BASE_ID || !table || !tables[table])
      throw new Error('Unexpected Airtable path ' + url.pathname);
    const rows = tables[table];
    if (method === 'GET') {
      const columns = url.searchParams.getAll('fields[]');
      const filter = url.searchParams.get('filterByFormula') ?? '';
      const records = rows
        .filter((r) => matches(r.fields, filter, r.id))
        .map((r) => ({
          ...r,
          fields: Object.fromEntries(
            Object.entries(r.fields).filter(
              ([key, value]) =>
                (!columns.length || columns.includes(key)) && !(Array.isArray(value) && !value.length),
            ),
          ),
        }));
      const start = Number(url.searchParams.get('offset') ?? 0);
      if (!Number.isInteger(start) || start < 0 || start > records.length) throw Error('Invalid offset');
      const end = start + 100;
      return Response.json({
        records: records.slice(start, end),
        ...(end < records.length ? { offset: String(end) } : {}),
      });
    }
    if (!fields || !['POST', 'PATCH'].includes(method)) throw new Error('Unexpected Airtable write');
    if (rejectRoom && table === ROOMS && method === 'PATCH') {
      rejectRoom = false;
      return Response.json({ error: 'Rejected test update' }, { status: 422 });
    }
    writes.push(method + ' ' + table);
    if (['Balance', 'Payments', 'Amount Paid', 'Rent Changes'].some((key) => key in fields))
      throw new Error('Attempt to write a derived field');
    let record: Row;
    if (method === 'POST') {
      if (id) throw new Error('Unexpected record ID on create');
      record = {
        id: 'recNew' + writes.length,
        fields,
        createdTime: new Date(Date.now() + writes.length * 1000).toISOString(),
      };
      rows.push(record);
    } else {
      const target = rows.find((r) => r.id === id);
      if (!target) throw new Error('Unknown patch target');
      Object.assign(target.fields, fields);
      record = target;
    }
    recalculate();
    if (table === lostResponseTable) {
      lostResponseTable = undefined;
      return new Response(null, { status: 504 });
    }
    return Response.json(record);
  }

  // One isolated transport per case. No request can fall through to a live service.
  vi.stubGlobal('fetch', async (input: RequestInfo, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    try {
      if (url.origin === AIRTABLE_ORIGIN) {
        if (source) throw Error('D1 attempted Airtable access');
        const fields = req.method === 'GET' ? undefined : (await req.json<{ fields: Fields }>()).fields;
        return airtable(url, req.method, fields);
      }
      if (url.href === env.DISCORD_WEBHOOK_URL) {
        const body = await req.json<{ embeds: { fields: { name: string }[] }[] }>();
        const fields = body.embeds[0]!.fields;
        if (fields.some((f) => f.name.includes('Errors'))) throw new Error('Generator reported errors');
        if (capture) deliveries.push({ method: 'discord', body });
        summaries++;
        return Response.json({});
      }
      if (url.origin !== TELEGRAM_ORIGIN || req.method !== 'POST')
        throw new Error('Unexpected outbound request');
      const method = url.pathname.split('/').at(-1);
      if (method === 'answerCallbackQuery') {
        if (capture) deliveries.push({ method, body: await req.json() });
        return Response.json({ ok: true, result: true });
      }
      const body = await req.json<TelegramMessage>();
      if (!['sendMessage', 'editMessageText'].includes(method!) || Number(body.chat_id) !== USER_ID)
        throw new Error('Unexpected Telegram method or audience');
      const markup =
        typeof body.reply_markup === 'string' ? JSON.parse(body.reply_markup) : body.reply_markup;
      if (capture) deliveries.push({ method, body: { ...body, reply_markup: markup } });
      screen = {
        id: Number(body.message_id ?? ++sequence),
        text: body.text,
        buttons: markup?.inline_keyboard.flat() ?? [],
      };
      return Response.json({ ok: true, result: { message_id: screen.id } });
    } catch (error) {
      errors.push(String(error));
      return Response.json({ error: 'Invalid fixture request' }, { status: 422 });
    }
  });

  async function send(update: object, expected: string[] = []) {
    if (source === 'd1' && !local) {
      local = await localRental(tables);
      original = structuredClone(tables);
    }
    lastUpdate = update;
    const before = writes.length;
    const previous = screen;
    const response = await worker.fetch(
      new Request('https://worker.test/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
        body: JSON.stringify(update),
      }),
      env,
    );
    expect(response.status).toBe(200);
    if (local) {
      await local.sync(tables, writes);
      expect(screen.text).not.toMatch(/airtable/i);
      for (const button of screen.buttons)
        expect(new TextEncoder().encode(button.callback_data).length).toBeLessThanOrEqual(64);
      if (screen.text.includes('Move-out saved')) {
        expect(screen.text).toContain('Tenancy rec');
        expect(screen.text).toContain('Room rec');
      }
      if (screen.text.includes('Payment recorded')) expect(screen.text).toContain('Receipt rec');
    }
    expect(errors).toEqual([]);
    expect(screen, 'Expected a Telegram message or edit').not.toBe(previous);
    expect(writes.slice(before), screen.text).toEqual(expected);
    const action = update as { message?: { text: string }; callback_query?: { data: string } };
    checkpoint(action.message?.text ?? action.callback_query!.data);
  }
  function tap(label: string, expected: string[] = []) {
    const matches = screen.buttons.filter((b) => b.text.includes(label));
    expect(matches, 'Expected one button containing ' + label + ' on ' + screen.text).toHaveLength(1);
    const update = callbackUpdate(++sequence, matches[0]!.callback_data) as {
      callback_query: { message: { message_id: number } };
    };
    update.callback_query.message.message_id = screen.id;
    return send(update, expected);
  }
  return {
    env,
    sync: async () => {
      await local?.sync(tables, writes);
      checkpoint('scheduled');
    },
    records: (table: string) => tables[table]!,
    refresh: recalculate,
    rejectRoomUpdate: () => {
      rejectRoom = true;
    },
    loseResponseAfterCommit: (table: string) => {
      if (local) local.loseResponseAfterCommit();
      else lostResponseTable = table;
    },
    async externalReceipt(id: string, bill: string, amount: number) {
      if (local) await local.externalReceipt(id, bill, amount);
      else {
        tables[PAYMENTS]!.push({ id, fields: { Charge: [bill], Amount: amount, Label: 'External' } });
        recalculate();
      }
    },
    replay: () => {
      if (!lastUpdate) throw Error('Nothing to replay');
      return send(lastUpdate);
    },
    added,
    row,
    tap,
    say: (text: string) => send(messageUpdate(++sequence, text)),
    text: () => screen.text,
    buttons: () => screen.buttons.map((b) => b.text).join('\n'),
    counts: () => order.map((table) => tables[table]!.length),
    writeCount: () => writes.length,
    createdId: (table: string) => row(table).id,
    financialRecords: () => [TENANTS, TENANCIES, CHARGES, PAYMENTS, CHANGES].map(added),
    notifications: () => {
      expect(errors).toEqual([]);
      return summaries;
    },
    assertOriginalRecordsUnchanged: () => {
      for (const table of order)
        expect(tables[table]!.slice(0, original[table]!.length)).toEqual(original[table]);
    },
  };
}
