import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { privateDirectory } from '../private-files';

it('accepts only an owner-only directory outside the repository, never a link to one', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'private-files-'));
  const link = dir + '-link';
  try {
    expect(privateDirectory(dir)).toBe(dir);
    symlinkSync(dir, link);
    expect(() => privateDirectory(link)).toThrow('private directory');
    chmodSync(dir, 0o750);
    expect(() => privateDirectory(dir)).toThrow('private directory');
    expect(() => privateDirectory(realpathSync('.'))).toThrow('private directory');
    expect(() => privateDirectory(realpathSync('scripts'))).toThrow('private directory');
  } finally {
    rmSync(link, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
