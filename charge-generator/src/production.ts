import { rentChangesTable } from '@rent/airtable-client';
import { createAirtableStore } from '@rent/database-airtable';
import { previewGeneration } from '@rent/database';
import { archiveClient, journalStore, productionStore, type ArchiveConfig } from '@rent/database-d1';
import {
	maintenance,
	operator,
	production,
	type Production,
	type ProductionMode,
} from '@rent/database/production-admission';
import { admission, unavailable } from '@rent/database/selection';
import { generateCharges } from './charges';
import { requireBearer } from './auth';
import type { Env } from './index';

type Config = Env & Production & ArchiveConfig;
export function generator(backend: ProductionMode) {
	async function bill(env: Config, now: Date) {
		await admission(production(env, backend), 'billing', async (_, track, verified) => {
			const rentalStore =
				backend === 'journal'
					? () => journalStore(env.PRODUCTION_DB!, now.toISOString().slice(0, 10), verified)
					: backend === 'd1'
						? () =>
								productionStore(
									env.PRODUCTION_DB!,
									now.toISOString().slice(0, 10),
									verified,
									archiveClient(env),
								)
						: undefined;
			await generateCharges(
				{ ...env, rentalStore },
				now,
				track(rentalStore ? rentalStore() : createAirtableStore(env)),
			);
		});
	}
	return {
		async scheduled(event: ScheduledController, env: Config, ctx: ExecutionContext) {
			ctx.waitUntil(bill(env, new Date(event.scheduledTime)));
		},
		async fetch(request: Request, env: Config) {
			const path = new URL(request.url).pathname;
			try {
				if (path === maintenance) {
					if (request.method !== 'GET' || !operator(request, env)) return new Response(null, { status: 401 });
					if (!env.RUN_TOKEN || !env.DISCORD_WEBHOOK_URL) throw Error('Missing generator settings');
					if (backend === 'airtable' && !rentChangesTable(env)) throw Error('Missing rent changes table');
					const owner = production(env, backend);
					const { generation, paused } = await owner.command({ action: 'status' });
					let archive: string | null = null;
					let revision: number | undefined;
					let preview: object | undefined;
					if (owner.journal) {
						revision = (await owner.verify()).revision;
						if (new URL(request.url).searchParams.has('verify')) {
							const now = new Date();
							const p = await previewGeneration(
								journalStore(env.PRODUCTION_DB!, now.toISOString().slice(0, 10)),
								now,
							);
							preview = {
								period: p.period,
								bills: p.bills.length,
								conflicts: p.pending.filter((item) => 'conflict' in item).length,
								cents: p.bills.reduce((sum, b) => sum + b.amountCents, 0),
							};
						}
					}
					if (backend === 'd1') {
						await owner.verify();
						archive = await archiveClient(env).check(env.PRODUCTION_DB!);
					}
					return Response.json(
						{ ...owner.identity, archive, generation, paused, revision, preview },
						{ headers: { 'Cache-Control': 'no-store' } },
					);
				}
				if (path === '/health') return Response.json({ ok: true, service: 'charge-generator' });
				if (path !== '/run') return new Response(null, { status: 404 });
				const denied = requireBearer(request, env.RUN_TOKEN);
				if (denied) return denied;
				await bill(env, new Date());
				return new Response('Done — check Discord');
			} catch {
				return unavailable();
			}
		},
	};
}
