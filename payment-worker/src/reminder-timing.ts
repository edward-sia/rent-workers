import type { AirtableReadHooks } from '@rent/airtable-client';

const SLOW_REMINDER_MS = 4000;

type ReminderTable = 'Tenancies' | 'Charges';

/** One instance per command. The two table reads overlap. */
export class ReminderTiming {
  private readonly started = Date.now();
  private readonly readMs: Record<ReminderTable, number | null> = { Tenancies: null, Charges: null };
  private readonly retries = { Tenancies: 0, Charges: 0 };
  private telegramMs = 0;

  async read<T>(table: ReminderTable, fetchTable: (hooks: AirtableReadHooks) => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      return await fetchTable({
        onRetry: () => { this.retries[table]++; },
        onTimeout: ({ page, attempt, headersReceived }) => {
          console.warn({ event: 'reminder_airtable_timeout', table, page, attempt, headersReceived });
        },
      });
    } finally {
      this.readMs[table] = Date.now() - started;
    }
  }

  async send(reply: () => Promise<unknown>): Promise<void> {
    const started = Date.now();
    try {
      await reply();
    } finally {
      this.telegramMs += Date.now() - started;
    }
  }

  logIfSlow(outcome: 'success' | 'error'): void {
    const totalMs = Date.now() - this.started;
    if (totalMs < SLOW_REMINDER_MS) return;
    console.info({
      event: 'reminder_slow', outcome, totalMs,
      tenanciesMs: this.readMs.Tenancies, chargesMs: this.readMs.Charges, telegramMs: this.telegramMs,
      tenanciesRetries: this.retries.Tenancies, chargesRetries: this.retries.Charges,
    });
  }
}
