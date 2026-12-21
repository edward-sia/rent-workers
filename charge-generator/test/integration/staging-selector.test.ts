import {
	createExecutionContext,
	createScheduledController,
	env,
	waitOnExecutionContext,
} from 'cloudflare:test';
import { expect, it, vi, afterEach } from 'vitest';
import worker from '../../src/staging';
import legacy, { type Env } from '../../src/index';

function fixture(backend = 'airtable') {
	const events: string[] = [];
	const command = vi.fn(async ({ action }: { action: string }) => {
		events.push(action);
		return { backend, generation: 1, token: 'ticket', release: 'a'.repeat(40) };
	});
	const config = {
		...(env as Env),
		AIRTABLE_BASE_ID: 'appzRYFa1yW5pQDEW',
		RENT_RELEASE: 'a'.repeat(40),
		RENT_D1_ID: '12345678-1234-4123-8123-123456789abc',
		RENT_MANIFEST: 'b'.repeat(64),
		RENT_CONTROL_TOKEN: 'c'.repeat(40),
		APP_VERSION: { id: 'gen-version' },
		RENT_SELECTOR: { idFromName: () => 1, get: () => ({ command }) },
		RENT_DB: {
			prepare() {
				throw Error('offline');
			},
		},
	} as any;
	const run = new Request('https://charge-generator-staging.demo.workers.dev/run', {
		headers: { Authorization: 'Bearer ' + config.RUN_TOKEN },
	});
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: RequestInfo | URL) => {
			const hostname = new URL(url instanceof Request ? url.url : String(url)).hostname;
			events.push(hostname);
			if (hostname === 'api.airtable.com') return Response.json({ records: [] });
			if (hostname === 'discord.test') return new Response(null, { status: 204 });
			throw Error('unexpected hostname');
		}),
	);
	return { config, command, events, run };
}
afterEach(() => vi.unstubAllGlobals());
it('T01 T08 holds the billing ticket through delivery for manual and waitUntil work', async () => {
	const { config, events, run } = fixture();
	expect((await worker.fetch(new Request(run.url), config)).status).toBe(401);
	expect(events).toEqual([]);
	expect((await worker.fetch(run, config)).status).toBe(200);
	for (let i = 0; i < 2; i++) {
		if (i) {
			const ctx = createExecutionContext();
			await worker.scheduled(createScheduledController(), config, ctx);
			await waitOnExecutionContext(ctx);
		}
		expect(events[0]).toBe('begin');
		expect(events).toContain('api.airtable.com');
		expect(events.slice(-2)).toEqual(['discord.test', 'finish']);
		events.length = 0;
	}
});
it('T04 T05 T12 never falls back to A when the selector or D1 is missing', async () => {
	const { config, events, run } = fixture('d1');
	expect((await worker.fetch(run, config)).status).toBe(503);
	expect(events).not.toContain('api.airtable.com');
	events.length = 0;
	expect((await worker.fetch(run, { ...config, RENT_SELECTOR: undefined })).status).toBe(503);
	expect((await legacy.fetch(run, config)).status).toBe(503);
	expect(events).toEqual([]);
});
