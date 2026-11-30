import { describe, it, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import { AirtableClient } from '../src/client';

const env = { AIRTABLE_TOKEN: 't', AIRTABLE_BASE_ID: 'app1' };
const T = z.object({ Name: z.string() });

beforeEach(() => vi.restoreAllMocks());

describe('AirtableClient — timeout', () => {
  it('passes an AbortSignal to fetch', async () => {
    const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async () => new Response(
      JSON.stringify({ records: [] }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const client = new AirtableClient(env);
    await client.fetchAll('tbl1', T);

    const [, init] = fetchMock.mock.calls[0]!;
    expect((init as RequestInit).signal).toBeDefined();
    expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it('stops retrying a timed-out read at the configured limit', async () => {
    const stalled = vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal!;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    );
    vi.stubGlobal('fetch', stalled);
    const client = new AirtableClient(env, { timeoutMs: 10, retries: 1 });
    const onTimeout = vi.fn();
    await expect(client.fetchAll('tbl1', T, {}, onTimeout)).rejects.toThrow(/timeout/i);
    expect(stalled).toHaveBeenCalledTimes(2);
    expect(onTimeout.mock.calls).toEqual([
      [{ page: 1, attempt: 1, headersReceived: false }],
      [{ page: 1, attempt: 2, headersReceived: false }],
    ]);
  });

  it('recovers when a page times out after the response headers arrive', async () => {
    const pages = vi.fn()
      .mockResolvedValueOnce(Response.json({ records: [{ id: 'a', fields: { Name: 'A' } }], offset: 'page2' }))
      .mockImplementationOnce((_url: string, init: RequestInit) => new Response(new ReadableStream({
        start(controller) {
          const signal = init.signal!;
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      })))
      .mockResolvedValueOnce(Response.json({ records: [{ id: 'b', fields: { Name: 'B' } }] }));
    vi.stubGlobal('fetch', pages);
    const client = new AirtableClient(env, { timeoutMs: 10, retries: 1 });

    const onTimeout = vi.fn();
    const rows = await client.fetchAll('tbl1', T, {}, onTimeout);
    expect(rows.map(row => row.id)).toEqual(['a', 'b']);
    expect(pages.mock.calls[2]?.[0]).toBe(pages.mock.calls[1]?.[0]);
    expect(onTimeout.mock.calls).toEqual([[{ page: 2, attempt: 1, headersReceived: true }]]);
  });
});
