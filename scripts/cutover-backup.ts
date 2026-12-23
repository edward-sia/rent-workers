import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import type { D1Database } from '@cloudflare/workers-types';
import { privateDirectory } from './export-rental-data';
import type { stageProduction } from './live-migration';
import { readRecovery, restoreCheckpoint } from './recover-live';
import { digest, check } from './rental-snapshot';

export async function confirmBackup(
  db: D1Database,
  imported: Awaited<ReturnType<typeof stageProduction>>,
  file: string,
  key: Buffer,
) {
  privateDirectory(dirname(file));
  const info = lstatSync(file);
  check(info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0, 'unsafe backup');
  const encrypted = readFileSync(file, 'utf8');
  const restored = restoreCheckpoint(encrypted, key);
  const { verified, revision, manifest, baseline, records } = imported;
  check(
    verified &&
      revision !== null &&
      restored.manifest === manifest &&
      restored.rows.length === records &&
      !restored.changes.length &&
      digest(restored.rows) === baseline &&
      digest(restored) === digest(await readRecovery(db)),
    'backup mismatch',
  );
  const backup = createHash('sha256').update(encrypted).digest('hex');
  await db.batch([
    db
      .prepare(
        `INSERT INTO write_guard SELECT 0 WHERE NOT EXISTS (
   SELECT 1 FROM rental_meta m CROSS JOIN rehearsal r WHERE m.revision=? AND r.manifest=? AND r.sealed=1 AND r.cursor=?
 ) OR EXISTS(SELECT 1 FROM recovery_changes) OR EXISTS(SELECT 1 FROM write_context) OR EXISTS(SELECT 1 FROM operations)`,
      )
      .bind(revision, manifest, records),
    db
      .prepare('INSERT INTO verified_backup VALUES(1,?,?,?) ON CONFLICT(singleton) DO NOTHING')
      .bind(backup, revision, records),
  ]);
  const row = await db
    .prepare(
      'SELECT release FROM production_identity CROSS JOIN verified_backup WHERE digest=? AND revision=? AND rows=?',
    )
    .bind(backup, revision, records)
    .first<string>('release');
  check(row, 'different backup registered');
  return { backup, importRelease: row };
}
