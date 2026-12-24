import { fictional, health, type Fictional } from '@rent/database/fictional';
import { withAdmission, unavailable } from '@rent/database/selection';
import { createD1Store } from '@rent/database-d1';
import { requireBearer } from './auth';
import { generateCharges } from './charges';
import type { Env } from './charges';

export default {
	async fetch(request: Request, env: Env & Fictional) {
		try {
			const path = new URL(request.url).pathname;
			if (path === '/health') return await health(env, 'charge-generator');
			if (path !== '/run') return new Response(null, { status: 404 });
			if (request.method !== 'POST') return new Response(null, { status: 405 });
			const denied = requireBearer(request, env.RUN_TOKEN);
			if (denied) return denied;
			await withAdmission(fictional(env), 'billing', async (_ticket, track) => {
				const now = new Date();
				const rentalStore = () => createD1Store(env.RENT_DB, now.toISOString().slice(0, 10));
				await generateCharges({ ...env, rentalStore }, now, track(rentalStore()));
			});
			return new Response('Done — check Discord');
		} catch {
			return unavailable();
		}
	},
};
