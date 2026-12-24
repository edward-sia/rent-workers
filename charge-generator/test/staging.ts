import { createAirtableStore, verifyAirtableAccess } from '@rent/database-airtable';
import { createD1Store } from '@rent/database-d1';
import {
	admission,
	authorised,
	controlPath,
	identity,
	unavailable,
	type Staging,
} from '@rent/database/selection';
import type { Env } from './index';
import { requireBearer } from '../src/auth';
import { generateCharges } from '../src/charges';

type Config = Env & Staging;

async function bill(env: Config, now: Date) {
	await admission(env, 'billing', async ({ backend }, track) => {
		const rentalStore =
			backend === 'd1' ? () => createD1Store(env.RENT_DB, now.toISOString().slice(0, 10)) : undefined;
		const store = rentalStore ? rentalStore() : createAirtableStore(env);
		await generateCharges({ ...env, rentalStore }, now, track(store));
	});
}

export default {
	async scheduled(event: ScheduledController, env: Config, ctx: ExecutionContext) {
		ctx.waitUntil(bill(env, new Date(event.scheduledTime)));
	},
	async fetch(request: Request, env: Config) {
		const url = new URL(request.url);
		if (url.pathname === '/health') return Response.json({ ok: true, service: 'charge-generator' });
		try {
			if (url.pathname === controlPath) {
				if (request.method !== 'GET' || !authorised(request, env) || env.RENT_CONTROL_TOKEN === env.RUN_TOKEN)
					return new Response(null, { status: 401 });
				const target = url.searchParams.get('check') ?? 'airtable';
				if (!['airtable', 'd1', 'recover-airtable'].includes(target))
					return new Response(null, { status: 400 });
				const current = await identity(env, target);
				if (target === 'recover-airtable') await verifyAirtableAccess(env, 'CHARGES');
				return Response.json({ ...current, checked: target }, { headers: { 'Cache-Control': 'no-store' } });
			}
			if (url.pathname !== '/run') return new Response('charge-generator is running');
			const denied = requireBearer(request, env.RUN_TOKEN);
			if (denied) return denied;
			await bill(env, new Date());
			return new Response('Done — check Discord');
		} catch {
			return unavailable();
		}
	},
};
