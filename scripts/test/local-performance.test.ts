import { expect, it, vi } from 'vitest';
import { compare } from '../compare-staging-runs';
import { measureLocal } from './measure-local';

it('P06 runs the fixed paired workload with a separate baseline for every write', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const evidence = await measureLocal();
    const report = compare(evidence);
    expect(report.issues).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.targetsMet).toBe(false);
    expect(report.environment).toBe('local');
    expect(report.usage.peakQueries).toBeLessThanOrEqual(50);
    expect(report.usage.rowsWritten).toBeGreaterThan(0);
    expect(evidence.samples).toHaveLength(260);
    const reads = evidence.samples.filter((s) => s.backend === 'd1' && s.fixture === 'baseline');
    expect(reads).toHaveLength(120);
    expect(reads.every((s) => s.queries === 1 && s.rowsWritten === 0)).toBe(true);
    expect(evidence.samples.every((s) => s.selectorMs! > 0 && s.storeMs! > 0)).toBe(true);
    if (process.env.RENT_LOCAL_REPORT === 'true') console.log(JSON.stringify(report));
  } finally {
    log.mockRestore();
    vi.unstubAllGlobals();
  }
}, 90000);
