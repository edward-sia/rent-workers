import { requireBearer } from './auth';
import { generateCharges, type ChargesEnv } from './charges';

export interface Env extends ChargesEnv {
  RUN_TOKEN: string;
}

export default {
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if ('PRODUCTION_GATE' in env || 'PRODUCTION_DB' in env || 'RENT_SELECTOR' in env || 'RENT_DB' in env || 'RENT_MAINTENANCE' in env) throw Error('Unexpected staging bindings');
    ctx.waitUntil(generateCharges(env, new Date(event.scheduledTime)));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__rental') return new Response(null, { status: 404 });
    if ('PRODUCTION_GATE' in env || 'PRODUCTION_DB' in env || 'RENT_SELECTOR' in env || 'RENT_DB' in env || 'RENT_MAINTENANCE' in env) return new Response(null, { status: 503 });
    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        service: 'charge-generator',
      });
    }

    if (url.pathname === '/run') {
      const denied = requireBearer(request, env.RUN_TOKEN);
      if (denied) return denied;

      await generateCharges(env);
      return new Response('Done — check Discord', { status: 200 });
    }
    return new Response('charge-generator is running', { status: 200 });
  },
};
