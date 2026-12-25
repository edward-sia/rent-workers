import { fetchMock } from 'cloudflare:test';
import { addDaysISO } from '@rent/tenancy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { melbourneDateISO } from '../../src/format';
import {
  PRIVATE_DETAIL,
  db,
  failReads,
  insert,
  migrate,
  readSession,
  seedSession,
  telegramUpdate,
} from './d1-bot';
import { TELEGRAM_ORIGIN, loggedText, messageUpdate, parseBody, stubTelegram } from './helpers';

beforeEach(async () => {
  await migrate();
  await seedRentals();
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

async function seedRentals(): Promise<void> {
  const today = melbourneDateISO();
  const rent = (id: string, label: string, days: number) => ({
    id, label, tenancy_id: 'recT1', kind: 'Rent', due_date: addDaysISO(today, days), amount_cents: 165_000,
  });
  await insert('tenancies', { id: 'recT1', label: '6B Sun Peng' });
  await insert(
    'charges',
    rent('recC1', 'March Rent', -74),
    rent('recC2', 'April Rent', -43),
    { ...rent('recC3', 'May Rent', -13), amount_cents: 200_000 },
    rent('recC4', 'June Rent', 2),
    rent('recPaid', 'Paid Rent', 3),
  );
  await insert(
    'payments',
    { id: 'recP1', charge_id: 'recC3', label: 'Part', amount_cents: 35_000 },
    { id: 'recP2', charge_id: 'recPaid', label: 'Full', amount_cents: 165_000 },
  );
}

function telegramAfter(onSend: () => void): any[] {
  const payloads: any[] = [];
  fetchMock.get(TELEGRAM_ORIGIN).intercept({ path: /.*/, method: 'POST' }).reply((opts) => {
    onSend();
    payloads.push(parseBody(opts.body));
    return { statusCode: 200, data: { ok: true, result: {} } };
  });
  return payloads;
}

describe('/reminder command', () => {
  it('answers on the same command when the read is slow, and records where the time went', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const telegram = stubTelegram(1);
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((query) => {
      if (query.includes('FROM charges')) clock.mockReturnValue(104_500);
      return prepare(query);
    });

    await telegramUpdate(messageUpdate(4, '/reminder'));

    expect(telegram.map((reply) => reply.text)).toEqual([
      expect.stringContaining('Pay now - subtotal $4,950.00'),
    ]);
    expect(info.mock.calls).toEqual([[{
      event: 'reminder_slow', outcome: 'success', totalMs: 4500,
      tenanciesMs: expect.any(Number), chargesMs: 4500, telegramMs: 0, tenanciesRetries: 0, chargesRetries: 0,
    }]]);
  });

  it.each([3999, 4000])('times the actual Telegram reply and applies the slow threshold at %i ms', async delay => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const replies = telegramAfter(() => { clock.mockReturnValue(100_000 + delay); });

    await telegramUpdate(messageUpdate(5, '/reminder'));

    expect(replies[0].text).toContain('Pay now');
    expect(info.mock.calls).toEqual(delay < 4000 ? [] : [[{
      event: 'reminder_slow', outcome: 'success', totalMs: 4000,
      tenanciesMs: 0, chargesMs: 0, telegramMs: 4000, tenanciesRetries: 0, chargesRetries: 0,
    }]]);
  });

  it('lists overdue and due-soon charges without changing the wizard session', async () => {
    const telegram = stubTelegram(1);
    const session = { step: 'enter_amount', chargeId: 'recOld' };
    await seedSession(session);

    const res = await telegramUpdate(messageUpdate(1, '/reminder'));

    expect(res.status).toBe(200);
    expect(await readSession()).toEqual(session);
    const text = String(telegram[0].text);
    expect(text).toContain('Pay now - subtotal $4,950.00');
    expect(text).toContain('6B Sun Peng - subtotal $4,950.00');
    expect(text).toContain('Due in next 14 days - subtotal $1,650.00');
    expect(text).toContain('6B Sun Peng - subtotal $1,650.00');
    expect(text).toContain('Rent');
    expect(text).not.toContain('Paid Rent');
  });

  it('includes a failed Telegram send and the fallback reply in one slow-command record', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.get(TELEGRAM_ORIGIN).intercept({ path: /.*/, method: 'POST' }).reply(() => {
      clock.mockReturnValue(103_000);
      return { statusCode: 400, data: { ok: false, error_code: 400, description: 'send failed' } };
    });
    const fallback = telegramAfter(() => { clock.mockReturnValue(105_000); });

    await telegramUpdate(messageUpdate(6, '/reminder'));

    expect(fallback[0].text).toContain('Failed to load reminders');
    expect(info.mock.calls).toEqual([[{
      event: 'reminder_slow', outcome: 'error', totalMs: 5000,
      tenanciesMs: 0, chargesMs: 0, telegramMs: 5000, tenanciesRetries: 0, chargesRetries: 0,
    }]]);
  });

  it('keeps the database error out of the reply and the log when a read fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const telegram = stubTelegram(1);
    failReads();

    await telegramUpdate(messageUpdate(3, '/reminder'));

    expect(String(telegram[0].text)).toContain('Failed to load reminders');
    expect(error).toHaveBeenCalledWith('[payment-bot] reminder failed: read Tenancies and Charges: request failed');
    expect(JSON.stringify(telegram) + loggedText(error)).not.toContain(PRIVATE_DETAIL);
  });

  it('rejects non-authorized users before reading the database', async () => {
    const telegram = stubTelegram(1);
    const reads = vi.spyOn(db, 'prepare');

    const res = await telegramUpdate(messageUpdate(2, '/reminder', 999));

    expect(res.status).toBe(200);
    expect(String(telegram[0].text)).toContain('Unauthorised');
    expect(reads).not.toHaveBeenCalled();
  });
});
