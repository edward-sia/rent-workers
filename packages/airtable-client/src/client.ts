import { z } from 'zod';
import { buildQS } from './qs';
import type { PortfolioTableEnv } from './tables';

export interface AirtableEnv extends PortfolioTableEnv {
  AIRTABLE_TOKEN:   string;
  AIRTABLE_BASE_ID: string;
}

export interface AirtableRecord<T> {
  id:     string;
  fields: T;
  createdTime?: string;
}

export type QueryParams = Record<string, string | string[]>;

export interface AirtableReadTimeout {
  page: number;
  attempt: number;
  headersReceived: boolean;
}

type ReadTimeoutHandler = (timeout: AirtableReadTimeout) => void;

export interface AirtableReadHooks {
  onTimeout?: ReadTimeoutHandler;
  onRetry?: () => void;
}

export interface AirtableClientOptions {
  /** Per-request timeout in ms. Default 10_000. */
  timeoutMs?: number;
  /** Max retries on 5xx / network error / timeout, for GET and PATCH only. Default 2. */
  retries?: number;
  /** Optional pacing for callers doing many serial requests, including pages. */
  beforeAttempt?: () => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRIES = 2;

/** The wait before retry number `attempt + 1`: 200 ms, then 800 ms (4x growth). */
export function retryBackoffMs(attempt: number): number {
  return 200 * Math.pow(4, attempt);
}

/**
 * The longest one call can take before it fails, when every attempt runs to its timeout.
 * A POST is sent once. A GET or PATCH is tried `retries + 1` times, with a wait between tries.
 * Use it to check that a run of calls fits inside a caller's own deadline.
 */
export function worstCaseCallMs(method: 'GET' | 'POST' | 'PATCH', opts: AirtableClientOptions = {}): number {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = method === 'POST' ? 0 : opts.retries ?? DEFAULT_RETRIES;
  let total = (retries + 1) * timeoutMs;
  for (let attempt = 0; attempt < retries; attempt += 1) total += retryBackoffMs(attempt);
  return total;
}

interface AirtableListResponse {
  records: AirtableRecord<unknown>[];
  offset?: string;
}

function checkedRecordId(id: string): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid Airtable record ID');
  return id;
}

function parsedRecord<T>(record: AirtableRecord<unknown>, fields: T): AirtableRecord<T> {
  const id = checkedRecordId(record.id);
  if (record.createdTime === undefined) return { id, fields };
  return { id, fields, createdTime: z.string().datetime().parse(record.createdTime) };
}

/** A retry may follow a committed PATCH, even if the final attempt was rejected. */
export class AirtableUpdateError extends Error {
  constructor(message: string, readonly retried: boolean) {
    super(message);
  }
}

export class AirtableClient {
  private readonly timeoutMs: number;
  private readonly beforeAttempt?: () => Promise<void>;
  private readonly retries:   number;

  constructor(
    private readonly env: AirtableEnv,
    opts: AirtableClientOptions = {},
  ) {
    this.beforeAttempt = opts.beforeAttempt;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retries   = opts.retries   ?? DEFAULT_RETRIES;
  }

  async fetchAll<T>(
    tableId: string,
    schema:  z.ZodType<T>,
    params:  QueryParams = {},
    observer?: ReadTimeoutHandler | AirtableReadHooks,
  ): Promise<AirtableRecord<T>[]> {
    const out: AirtableRecord<T>[] = [];
    const seen = new Set<string>();
    let offset: string | undefined;
    let page = 1;
    const hooks = typeof observer === 'function' ? { onTimeout: observer } : observer;

    do {
      const url = `${this.tableUrl(tableId)}?${buildQS(params, offset)}`;
      let data: AirtableListResponse;
      try {
        data = await this.requestJson<AirtableListResponse>(url, {}, hooks && { page, ...hooks });
      } catch (e) {
        throw new Error(`Airtable fetch [${tableId}]: ${(e as Error).message}`);
      }
      for (const r of data.records) {
        const result = schema.safeParse(r.fields);
        if (!result.success) {
          const issue = result.error.issues[0];
          throw new Error(
            `Airtable schema mismatch [${tableId}/${r.id}] at ${issue?.path.join('.')}: ${issue?.message}`,
          );
        }
        if (seen.has(r.id)) throw new Error('Duplicate Airtable record ID');
        seen.add(r.id);
        out.push(parsedRecord(r, result.data));
      }
      offset = data.offset;
      page += 1;
    } while (offset);

    return out;
  }

  async create<T>(
    tableId: string,
    schema:  z.ZodType<T>,
    fields:  Partial<T>,
  ): Promise<AirtableRecord<T>> {
    const url = `${this.tableUrl(tableId)}`;
    let data: AirtableRecord<unknown>;
    try {
      data = await this.requestJson<AirtableRecord<unknown>>(url, {
        method: 'POST',
        body:   JSON.stringify({ fields }),
      });
    } catch (e) {
      throw new Error(`Airtable create [${tableId}]: ${(e as Error).message}`);
    }
    const parsed = schema.safeParse(data.fields);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(
        `Airtable schema mismatch on create [${tableId}/${data.id}] at ${issue?.path.join('.')}: ${issue?.message}`,
      );
    }
    return parsedRecord(data, parsed.data);
  }

  async update<T>(
    tableId:  string,
    schema:   z.ZodType<T>,
    recordId: string,
    fields:   Partial<T>,
  ): Promise<AirtableRecord<T>> {
    const url = `${this.tableUrl(tableId)}/${checkedRecordId(recordId)}`;
    let retried = false;
    let data: AirtableRecord<unknown>;
    try {
      data = await this.requestJson<AirtableRecord<unknown>>(url, {
        method: 'PATCH',
        body:   JSON.stringify({ fields }),
      }, { onRetry: () => { retried = true; } });
    } catch (e) {
      throw new AirtableUpdateError(`Airtable update [${tableId}]: ${(e as Error).message}`, retried);
    }
    if (data.id !== recordId) throw new Error('Unexpected Airtable update record ID');
    const parsed = schema.safeParse(data.fields);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(
        `Airtable schema mismatch on update [${tableId}/${data.id}] at ${issue?.path.join('.')}: ${issue?.message}`,
      );
    }
    return parsedRecord(data, parsed.data);
  }

  private tableUrl(tableId: string): string {
    if (!/^app[A-Za-z0-9]+$/.test(this.env.AIRTABLE_BASE_ID) || !/^tbl[A-Za-z0-9]+$/.test(tableId)) {
      throw new Error('Invalid Airtable base or table ID');
    }
    return `https://api.airtable.com/v0/${this.env.AIRTABLE_BASE_ID}/${tableId}`;
  }

  private headers(): Record<string, string> {
    return {
      'Authorization': `Bearer ${this.env.AIRTABLE_TOKEN}`,
      'Content-Type':  'application/json',
    };
  }

  /**
   * Send one request, retrying a 5xx, network error or timeout for GET and PATCH.
   * POST is sent once: a POST that failed this way may still have created the record,
   * so sending it again could create a duplicate.
   */
  private async requestJson<T>(
    url: string,
    init: RequestInit = {},
    observer?: ({ page: number } & AirtableReadHooks) | { onRetry: () => void },
  ): Promise<T> {
    const baseInit: RequestInit = {
      ...init,
      headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
    };
    const retries = (init.method ?? 'GET') === 'POST' ? 0 : this.retries;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) observer?.onRetry?.();
      if (this.beforeAttempt) await this.beforeAttempt();
      const signal = AbortSignal.timeout(this.timeoutMs);
      let headersReceived = false;
      try {
        const res = await fetch(url, { ...baseInit, signal });
        headersReceived = true;
        // A timeout can also interrupt the body after fetch has returned the headers.
        if (res.ok) return await res.json() as T;
        const detail = await res.text().catch(() => '');
        const httpError = new Error(`HTTP ${res.status}: ${detail}`);
        if (res.status < 500) throw httpError;
        lastErr = httpError;
      } catch (e) {
        const aborted = e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError');
        if (!(e instanceof TypeError) && !aborted) throw e;
        lastErr = e;
      } finally {
        if (observer && 'page' in observer && signal.aborted) {
          observer.onTimeout?.({ page: observer.page, attempt: attempt + 1, headersReceived });
        }
      }
      if (attempt < retries) await this.sleep(retryBackoffMs(attempt));
    }
    throw lastErr ?? new Error('unreachable');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(r => setTimeout(r, ms));
  }
}
