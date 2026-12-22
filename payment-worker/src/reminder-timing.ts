import type { ReadHooks } from '@rent/database';

const SLOW_REMINDER_MS = 4000;

type ReminderTable = 'Tenancies' | 'Charges';

export class ReminderTiming {
  private readonly started = Date.now();
  private readonly readMs: Record<ReminderTable, number | null> = { Tenancies: null, Charges: null };
  private readonly retries = { Tenancies: 0, Charges: 0 };
  private telegramMs = 0;
  private d1ReadMs?: number;

  finishD1Read(success: boolean) {
    this.d1ReadMs = Date.now() - this.started;
    if (!success) this.logIfSlow('error');
  }

  async read<T>(table: ReminderTable, fetchTable: (hooks: ReadHooks) => Promise<T>): Promise<T> {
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
    const reads = this.d1ReadMs === undefined ? {
      tenanciesMs: this.readMs.Tenancies, chargesMs: this.readMs.Charges,
      tenanciesRetries: this.retries.Tenancies, chargesRetries: this.retries.Charges,
    } : { d1ReadMs: this.d1ReadMs };
    console.info({ event: 'reminder_slow', outcome, totalMs, ...reads, telegramMs: this.telegramMs });
  }
}
