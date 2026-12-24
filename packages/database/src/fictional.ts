import { verifyDataset, type Admission, type Command, type Status } from './selection';

export type Fictional = {
  RENT_DB: D1Database;
  RENT_SELECTOR: DurableObjectNamespace;
  APP_VERSION: { id: string };
};
export const fixture = '30e8949d48d29bcf9f99ff3e3e5b5fea16a0f505a627cf5808cd472fb9ee2432';

export function fictional(env: Fictional): Admission {
  if ('PRODUCTION_DB' in env || 'PRODUCTION_GATE' in env) throw Error('Unexpected production binding');
  const id = env.RENT_SELECTOR.idFromName('fictional');
  type Gate = { command(input: Command): Promise<Status> };
  return {
    release: fixture,
    fixed: 'd1',
    command: (input) =>
      (env.RENT_SELECTOR.get(id) as unknown as Gate).command({ ...input, dataset: fixture }),
    verify: (reads) => verifyDataset({ RENT_DB: env.RENT_DB, RENT_MANIFEST: fixture }, reads),
  };
}

export async function health(env: Fictional, service: string) {
  const owner = fictional(env);
  await owner.verify();
  const state = await owner.command({ action: 'status' });
  if (state.paused || state.backend !== 'd1' || state.dataset !== fixture) throw Error('Staging unavailable');
  return Response.json(
    { service, ok: true, backend: 'd1', fictional: true, version: env.APP_VERSION.id },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
