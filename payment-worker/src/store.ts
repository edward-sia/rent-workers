import type { RentalStore } from '@rent/database';
import type { Context } from 'grammy';
import type { Env } from './types';

const stores = new WeakMap<Context, RentalStore>();
export function storeFor(ctx: Context, env: Env): RentalStore {
  const existing = stores.get(ctx);
  if (existing) return existing;
  const store = env.rentalStore?.() ?? env.comparison?.store();
  if (!store) throw Error('Missing rental store');
  const tracked = env.trackStore?.(store) ?? store;
  stores.set(ctx, tracked);
  return tracked;
}
