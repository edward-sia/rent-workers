import { DurableObject } from 'cloudflare:workers';
import { fixture, fictional, health, type Fictional } from '@rent/database/fictional';
import { unavailable, type Command } from '@rent/database/selection';
import { coordinate } from './staging-selector';
import { guardedBot } from './guarded-bot';
import type { Env } from './types';
export { ConfirmLock } from './confirm-lock';

export class FictionalGate extends DurableObject {
  async command(input: Command) {
    if (!['status', 'begin', 'writing', 'finish', 'notified'].includes(input.action))
      throw Error('Unsupported operation');
    const fixed = { backend: 'd1' as const, version: fixture };
    const storage = this.ctx.storage;
    if (!coordinate(storage, { action: 'status' }).generation)
      coordinate(
        storage,
        { action: 'resume', generation: 0, release: fixture, dataset: fixture },
        { ...fixed, versions: { bot: fixture, billing: fixture } },
      );
    return coordinate(storage, input, fixed);
  }
}

export default {
  async fetch(request: Request, env: Env & Fictional) {
    try {
      const path = new URL(request.url).pathname;
      if (path === '/health') return await health(env, 'payment-bot');
      if (path !== '/') return new Response(null, { status: 404 });
      return await guardedBot(request, { ...env, PORTFOLIO_ENABLED: 'true' }, Date.now(), fictional(env));
    } catch {
      return unavailable();
    }
  },
};
