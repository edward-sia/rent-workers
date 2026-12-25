import { localRental } from './local-rental';
import { expect, vi } from 'vitest';
import worker from '../index';
import {
  TELEGRAM_ORIGIN,
  CHARGES,
  PAYMENTS,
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

type Button = { text: string; callback_data: string };
type TelegramMessage = {
  chat_id: number;
  message_id?: number;
  text: string;
  reply_markup?: string | { inline_keyboard: Button[][] };
};

// Remove artificial KV spacing only for functional journeys. Timing tests keep their own clocks.
export function useWalkthroughClock() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(today + 'T01:00:00Z') });
  const timer = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    timer(fn, ms === 1050 ? 0 : ms, ...args),
  );
}

export function walkthrough(seeded?: Awaited<ReturnType<typeof localRental>>) {
  let local = seeded;
  const env = {
    ...testEnv,
    rentalStore: () => local!.create(),
    PORTFOLIO_ENABLED: 'true',
    RUN_TOKEN: 'test-only',
    DISCORD_WEBHOOK_URL: discord + '/summary',
  };
  const tables = local?.tables ?? startingRecords();
  const writes: string[] = [];
  const errors: string[] = [];
  const sent: string[] = [];
  let lastUpdate: object | undefined;
  let summaries = 0;
  let sequence = 100;
  let screen: { id: number; text: string; buttons: Button[] } = { id: 0, text: '', buttons: [] };
  let original = structuredClone(tables);
  const added = (table: string) => tables[table]!.slice(original[table]!.length);
  const row = (table: string) => {
    const record = added(table)[0];
    if (!record) throw new Error('Missing new record in ' + table);
    return record;
  };

  // One isolated transport per case. No request can fall through to a live service.
  vi.stubGlobal('fetch', async (input: RequestInfo, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    try {
      if (url.href === env.DISCORD_WEBHOOK_URL) {
        const body = await req.json<{ embeds: { fields: { name: string }[] }[] }>();
        const fields = body.embeds[0]!.fields;
        if (fields.some((f) => f.name.includes('Errors'))) throw new Error('Generator reported errors');
        summaries++;
        return Response.json({});
      }
      if (url.origin !== TELEGRAM_ORIGIN || req.method !== 'POST')
        throw new Error('Unexpected outbound request');
      const method = url.pathname.split('/').at(-1);
      if (method === 'answerCallbackQuery') return Response.json({ ok: true, result: true });
      const body = await req.json<TelegramMessage>();
      if (!['sendMessage', 'editMessageText'].includes(method!) || Number(body.chat_id) !== USER_ID)
        throw new Error('Unexpected Telegram method or audience');
      const markup =
        typeof body.reply_markup === 'string' ? JSON.parse(body.reply_markup) : body.reply_markup;
      sent.push(body.text);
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

  async function open() {
    if (!local) {
      local = await localRental(tables);
      original = structuredClone(tables);
    }
    return local;
  }

  async function send(update: object, expected: string[] = []) {
    const rental = await open();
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
    await rental.sync(tables, writes);
    expect(screen.text).not.toMatch(/airtable/i);
    for (const button of screen.buttons)
      expect(new TextEncoder().encode(button.callback_data).length).toBeLessThanOrEqual(64);
    if (screen.text.includes('Move-out saved')) {
      expect(screen.text).toContain('Tenancy rec');
      expect(screen.text).toContain('Room rec');
    }
    if (screen.text.includes('Payment recorded')) expect(screen.text).toContain('Receipt rec');
    expect(errors).toEqual([]);
    expect(screen, 'Expected a Telegram message or edit').not.toBe(previous);
    expect(writes.slice(before), screen.text).toEqual(expected);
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
    sync: async () => (await open()).sync(tables, writes),
    records: (table: string) => tables[table]!,
    sent,
    loseResponseAfterCommit: () => local!.loseResponseAfterCommit(),
    externalReceipt: (id: string, bill: string, amount: number) => local!.externalReceipt(id, bill, amount),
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
