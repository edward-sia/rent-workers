import type { WizardSession } from './types';

export interface SessionStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: KVNamespacePutOptions): Promise<void>;
  delete(key: string): Promise<void>;
}

export function sessionsFor(kv: SessionStore, generation: number): SessionStore {
  const scoped = (key: string) => key.replace('session:', `session:${generation}:`);
  return {
    get: (key) => kv.get(scoped(key)),
    put: (key, value, options) => kv.put(scoped(key), value, options),
    delete: (key) => kv.delete(scoped(key)),
  };
}

const sessionKey = (userId: number): string => `session:${userId}`;

export async function getSession(userId: number, kv: SessionStore): Promise<WizardSession> {
  const raw = await kv.get(sessionKey(userId));
  return raw ? (JSON.parse(raw) as WizardSession) : { step: 'idle' };
}

export async function setSession(userId: number, session: WizardSession, kv: SessionStore): Promise<void> {
  await kv.put(sessionKey(userId), JSON.stringify(session), { expirationTtl: 3600 });
}

export async function clearSession(userId: number, kv: SessionStore): Promise<void> {
  await kv.delete(sessionKey(userId));
}

export const buttonPrefix = (generation: number) => 'g' + generation.toString(36) + ':';
export function tagButton(generation: number, data: string) {
  const tagged = buttonPrefix(generation) + data;
  if (new TextEncoder().encode(tagged).length > 64) throw Error('Oversized button');
  return tagged;
}
