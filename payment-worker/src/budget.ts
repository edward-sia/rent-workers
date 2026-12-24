import type { Context } from 'grammy';

import { MAX_MOVE_IN_RENT_CHARGES } from '@rent/tenancy';

export const WEBHOOK_TIMEOUT_MS = 50_000;

const CREATE_BUDGET_MS = 4000;
const UPDATE_BUDGET_MS = 13000;

export const MOVE_IN_CONFIRM_WORST_CASE_MS =
  saveDuration(3 + MAX_MOVE_IN_RENT_CHARGES, 1);

/** Time left for the rest of a Confirm: the ConfirmLock claim, KV writes and Telegram calls. */
export const OTHER_CALLS_ALLOWANCE_MS = 8000;

const started = new WeakMap<Context, number>();

export function markUpdateStart(ctx: Context, now = Date.now()): void {
  started.set(ctx, now);
}

function remaining(ctx: Context): number {
  const start = started.get(ctx);
  if (start === undefined) return 0;
  return WEBHOOK_TIMEOUT_MS - OTHER_CALLS_ALLOWANCE_MS - Math.max(0, Date.now() - start);
}

/** Check immediately before claiming. Elapsed time includes all read pages and retries. */
export function fitsSave(ctx: Context, creates: number, patches: number): boolean {
  return saveDuration(creates, patches) <= remaining(ctx);
}

export function saveDuration(creates: number, patches: number): number {
  return creates * CREATE_BUDGET_MS + patches * UPDATE_BUDGET_MS;
}

export class ReadDeadlineError extends Error {
  constructor() { super('Too little time left to verify the records. Try again.'); }
}

/** Only pass side-effect-free reads. A pending page may settle after the deadline. */
export async function boundedRead<T>(ctx: Context, read: () => Promise<T>): Promise<T> {
  const ms = remaining(ctx);
  if (ms <= 0) throw new ReadDeadlineError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadDeadlineError()), ms);
  });
  try {
    return await Promise.race([read(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
