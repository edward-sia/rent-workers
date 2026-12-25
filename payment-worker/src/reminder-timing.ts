const SLOW_REMINDER_MS = 4000;

export class ReminderTiming {
  private readonly started = Date.now();
  private telegramMs = 0;
  private d1ReadMs?: number;

  finishD1Read(success: boolean) {
    this.d1ReadMs = Date.now() - this.started;
    if (!success) this.logIfSlow('error');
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
    console.info({ event: 'reminder_slow', outcome, totalMs, d1ReadMs: this.d1ReadMs, telegramMs: this.telegramMs });
  }
}
