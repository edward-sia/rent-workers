import type { Context } from 'grammy';

import { worstCaseCallMs } from '@rent/airtable-client';
import { MAX_MOVE_IN_RENT_CHARGES } from '@rent/tenancy';
import { AIRTABLE_TIMEOUT_MS } from './airtable';

/**
 * How long grammY waits for a handler before it gives up. Its default is 10 s, which a
 * move-in Confirm against a slow Airtable can pass. Giving up mid-save leaves the session
 * at `saving` with some writes done.
 */
export const WEBHOOK_TIMEOUT_MS = 50_000;

const options = { timeoutMs: AIRTABLE_TIMEOUT_MS };

/**
 * The longest a move-in Confirm's Airtable writes can take, when every call runs to its
 * timeout. It matches `saveMoveIn` in `movein.ts`: POSTs for the tenant, the tenancy, each
 * rent charge and the bond, and one PATCH for the room. Change both together.
 */
export const MOVE_IN_CONFIRM_WORST_CASE_MS =
  (3 + MAX_MOVE_IN_RENT_CHARGES) * worstCaseCallMs('POST', options) + worstCaseCallMs('PATCH', options);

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
  return creates * worstCaseCallMs('POST', options) + patches * worstCaseCallMs('PATCH', options);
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
