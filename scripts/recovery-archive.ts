import { openSync, closeSync, lstatSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { archiveScope, type ArchiveConfig } from '@rent/database-d1';
import { checkpoint, reconstruct, restoreCheckpoint, type Recovery } from './recover-live';
import { mainScript, privateDirectory } from './export-rental-data';
import { check, digest } from './rental-snapshot';

const message = z
  .object({
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    attempt: z.string().uuid(),
    action: z.enum(['check', 'reserve', 'commit']),
    previous: z.number().int().safe().nonnegative(),
    next: z.number().int().safe().nonnegative(),
    body: z.string().max(4194304),
  })
  .strict();
function transaction<T>(file: string, work: (db: DatabaseSync) => T) {
  privateDirectory(dirname(file));
  const info = lstatSync(file);
  check(info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0, 'unsafe archive');
  const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file);
  try {
    db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    const result = work(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
export async function initializeArchive(
  file: string,
  baseline: Recovery,
  config: ArchiveConfig,
  baselineDigest: string,
) {
  baseline = structuredClone(baseline);
  const scope = await archiveScope(config);
  check(
    baseline.manifest === config.PRODUCTION_MANIFEST &&
      digest(baseline.rows) === baselineDigest &&
      baseline.changes.length === 0 &&
      baseline.rows.length > 0,
    'expected sealed baseline',
  );
  privateDirectory(dirname(file));
  closeSync(openSync(file, 'wx', 0o600));
  transaction(file, (db) => {
    db.exec(`CREATE TABLE archive(scope TEXT PRIMARY KEY,baseline TEXT NOT NULL,sequence INTEGER NOT NULL,attempts INTEGER NOT NULL,pending TEXT) STRICT;
 CREATE TABLE events(attempt TEXT PRIMARY KEY,request TEXT NOT NULL,result TEXT) STRICT;`);
    db.prepare('INSERT INTO archive VALUES(?,?,0,0,NULL)').run(
      scope,
      checkpoint({ scope, baseline }, Buffer.from(config.ARCHIVE_KEY, 'hex')),
    );
  });
}
export async function archiveRequest(file: string, token: string, request: Request) {
  const auth = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from('Bearer ' + token);
  if (
    request.method !== 'POST' ||
    !token ||
    token.length < 32 ||
    auth.length !== expected.length ||
    !timingSafeEqual(auth, expected)
  )
    return new Response(null, { status: 401 });
  try {
    const { body, ...fields } = message.parse(await request.json());
    const { scope, action, attempt, previous, next } = fields;
    transaction(file, (db) => {
      const state = db.prepare('SELECT sequence,pending FROM archive WHERE scope=?').get(scope);
      check(state && previous === state.sequence && next >= previous, 'wrong recovery point');
      if (action === 'commit') {
        check(body && state.pending === attempt, 'wrong attempt');
        check(
          db.prepare('UPDATE events SET result=? WHERE attempt=? AND result IS NULL').run(body, attempt)
            .changes === 1,
          'duplicate commit',
        );
        db.prepare('UPDATE archive SET sequence=?, pending=NULL').run(next);
      } else {
        check(!state.pending && previous === next, 'unfinished write');
        if (action === 'reserve') {
          check(body, 'missing reservation');
          db.prepare('INSERT INTO events VALUES(?,?,NULL)').run(attempt, body);
          db.prepare('UPDATE archive SET attempts=attempts+1,pending=?').run(attempt);
        }
      }
    });
    return Response.json(fields, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return new Response(null, { status: 409 });
  }
}

type Evidence = Omit<z.infer<typeof message>, 'body'> & { operation: string; changes: Recovery['changes'] };
async function recover(file: string, config: ArchiveConfig, frozen?: Recovery, approved?: string) {
  const scope = await archiveScope(config);
  const key = Buffer.from(config.ARCHIVE_KEY, 'hex');
  return transaction(file, (db) => {
    const state = db.prepare('SELECT * FROM archive WHERE scope=?').get(scope);
    check(state && Boolean(state.pending) === Boolean(frozen), 'unexpected recovery state');
    const seed = restoreCheckpoint<{ scope: string; baseline: Recovery }>(String(state.baseline), key);
    check(seed.scope === scope && seed.baseline.manifest === config.PRODUCTION_MANIFEST, 'baseline');
    const changes: Recovery['changes'] = [];
    let pending: Evidence | undefined;
    const events = db.prepare('SELECT * FROM events ORDER BY rowid').all();
    check(events.length === state.attempts, 'event count');
    for (const event of events) {
      const intent = restoreCheckpoint<Evidence>(String(event.request), key);
      if (!event.result) {
        check(
          !pending &&
            event.attempt === state.pending &&
            intent.scope === scope &&
            intent.previous === changes.length &&
            intent.attempt === event.attempt &&
            intent.action === 'reserve',
          'bad reservation',
        );
        pending = intent;
        continue;
      }
      check(!pending, 'incomplete history');
      const commit = restoreCheckpoint<Evidence>(String(event.result), key);
      for (const record of [intent, commit]) {
        check(
          record.scope === scope && record.previous === changes.length && record.attempt === event.attempt,
          'mismatched event',
        );
      }
      check(
        intent.action === 'reserve' &&
          commit.action === 'commit' &&
          commit.operation === intent.operation &&
          commit.changes.every((c) => c.operation === intent.operation),
        'wrong operation',
      );
      changes.push(...commit.changes);
      check(changes.length === commit.next, 'incomplete batch');
    }
    check(changes.length === state.sequence, 'missing tail');
    if (!frozen) return { snapshot: reconstruct(seed.baseline, changes) };
    check(pending && pending.previous === changes.length, 'no pending attempt');
    const tail = frozen.changes.slice(changes.length);
    check(
      tail.every((c) => c.operation === pending.operation),
      'unrelated operation',
    );
    const snapshot = reconstruct(seed.baseline, changes.concat(tail));
    check(digest(snapshot) === digest(frozen), 'divergent frozen snapshot');
    const review = {
      operation: pending.operation,
      count: tail.length,
      approval: digest({ pending, frozen }),
    };
    if (approved !== undefined) {
      check(approved === review.approval, 'unapproved recovery');
      const result = checkpoint(
        { ...pending, action: 'commit', changes: tail, next: frozen.changes.length },
        key,
      );
      check(
        db
          .prepare('UPDATE events SET result=? WHERE attempt=? AND result IS NULL')
          .run(result, pending.attempt).changes === 1,
        'stale attempt',
      );
      db.prepare('UPDATE archive SET sequence=?,pending=NULL').run(frozen.changes.length);
    }
    return { snapshot, review };
  });
}

export async function restoreArchive(file: string, config: ArchiveConfig) {
  return (await recover(file, config)).snapshot;
}
export async function reviewPending(file: string, config: ArchiveConfig, frozen: Recovery) {
  return (await recover(file, config, frozen)).review!;
}
export async function resolvePending(
  file: string,
  config: ArchiveConfig,
  frozen: Recovery,
  approved: string,
) {
  check(approved, 'missing approval');
  return (await recover(file, config, frozen, approved)).snapshot;
}

export async function serveArchive(file: string, token: string, port: number) {
  check(token.length >= 32 && lstatSync(file).isFile(), 'receiver configuration');
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/append') return res.writeHead(404).end();
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const data of req) {
        bytes += data.length;
        if (bytes > 4300000) return res.writeHead(413).end();
        chunks.push(data);
      }
      const request = new Request('http://localhost/append', {
        method: 'POST',
        headers: { authorization: req.headers.authorization ?? '' },
        body: Buffer.concat(chunks),
      });
      const result = await archiveRequest(file, token, request);
      res
        .writeHead(result.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(await result.text());
    } catch {
      res.writeHead(503).end();
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

if (mainScript(import.meta.url)) {
  const [file] = process.argv.slice(2);
  if (!file) throw Error('Missing archive path');
  serveArchive(file, process.env.ARCHIVE_TOKEN ?? '', Number(process.env.PORT ?? 8080)).catch(() => {
    console.error('Archive unavailable');
    process.exitCode = 1;
  });
}
