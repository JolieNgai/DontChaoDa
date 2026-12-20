import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  aggregate,
  driftRatio,
  evaluate,
  main,
  parseCsv,
  parseJtl,
  percentile,
  summarize,
  toMarkdown,
  topFailures,
} from './jmeter-report.mjs';

const HEADER =
  'timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect';

const row = (ts, elapsed, label, ok = true, code = '200', failure = '') =>
  `${ts},${elapsed},${label},${code},OK,Users 1-1,text,${ok},${failure},100,50,1,1,http://x,${elapsed},0,1`;

const sample = (timeStamp, elapsed, label = 'Login', success = true) => ({
  timeStamp,
  elapsed,
  label,
  responseCode: success ? '200' : '400',
  success,
  failureMessage: success ? '' : 'Assertion failed',
});

describe('parseCsv', () => {
  it('handles quoted fields containing commas, quotes and newlines', () => {
    const rows = parseCsv('a,b,c\n1,"x, ""y""\nz",3\r\n');
    expect(rows).toEqual([
      ['a', 'b', 'c'],
      ['1', 'x, "y"\nz', '3'],
    ]);
  });

  it('ignores blank lines and handles missing trailing newline', () => {
    expect(parseCsv('a,b\n\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });
});

describe('parseJtl', () => {
  it('maps JMeter CSV columns to samples', () => {
    const samples = parseJtl(
      [HEADER, row(1000, 12, 'Login'), row(1010, 30, 'Register', false, '400', '"Expected 200, got 400"')].join('\n'),
    );
    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({ timeStamp: 1000, elapsed: 12, label: 'Login', success: true });
    expect(samples[1]).toMatchObject({ success: false, responseCode: '400', failureMessage: 'Expected 200, got 400' });
  });

  it('throws when required columns are missing', () => {
    expect(() => parseJtl('foo,bar\n1,2')).toThrow(/missing column/);
  });

  it('returns no samples for an empty file', () => {
    expect(parseJtl('')).toEqual([]);
  });
});

describe('percentile', () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100

  it('uses nearest-rank', () => {
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 99)).toBe(99);
    expect(percentile(values, 100)).toBe(100);
  });

  it('handles edge cases', () => {
    expect(percentile([], 95)).toBe(0);
    expect(percentile([7], 1)).toBe(7);
  });
});

describe('summarize / aggregate', () => {
  it('handles stress-sized runs with out-of-order timestamps', () => {
    const samples = Array(349070).fill(sample(1500, 10));
    samples[1] = sample(1000, 1000, 'Login', false);
    samples[2] = sample(900, 10);
    const stats = aggregate(samples);
    expect(stats.TOTAL).toMatchObject({ count: 349070, errors: 1, throughput: 317336.36 });
    expect(stats.Login).toEqual(stats.TOTAL);
  });

  it('computes counts, error rate, latency stats and throughput', () => {
    const samples = [sample(0, 100), sample(500, 200), sample(900, 100, 'Login', false)];
    const s = summarize(samples);
    expect(s.count).toBe(3);
    expect(s.errors).toBe(1);
    expect(s.errorRate).toBeCloseTo(1 / 3);
    expect(s.avg).toBe(133);
    expect(s.min).toBe(100);
    expect(s.max).toBe(200);
    expect(s.throughput).toBe(3); // 3 samples over 1.0s (0 -> 1000ms)
  });

  it('returns zeros for no samples', () => {
    expect(summarize([])).toMatchObject({ count: 0, errorRate: 0, throughput: 0 });
  });

  it('groups by label and adds TOTAL', () => {
    const stats = aggregate([sample(0, 10, 'Register'), sample(1, 20, 'Login'), sample(2, 30, 'Login')]);
    expect(Object.keys(stats)).toEqual(['Login', 'Register', 'TOTAL']);
    expect(stats.Login.count).toBe(2);
    expect(stats.TOTAL.count).toBe(3);
  });
});

describe('driftRatio', () => {
  it('is 1 for too few samples', () => {
    expect(driftRatio([sample(0, 10)])).toBe(1);
  });

  it('detects latency growing over the run (soak degradation)', () => {
    const samples = Array.from({ length: 90 }, (_, i) => sample(i * 100, i < 30 ? 10 : i < 60 ? 15 : 40));
    expect(driftRatio(samples)).toBe(4);
  });

  it('is ~1 for a stable run', () => {
    const samples = Array.from({ length: 90 }, (_, i) => sample(i * 100, 20));
    expect(driftRatio(samples)).toBe(1);
  });
});

describe('evaluate', () => {
  const stats = aggregate(Array.from({ length: 100 }, (_, i) => sample(i * 10, i + 1, 'Login', i !== 0)));

  it('passes when within thresholds', () => {
    const r = evaluate(stats, { errorRate: 0.05, p95: 200, minThroughput: 1 });
    expect(r.passed).toBe(true);
    expect(r.checks).toHaveLength(3);
  });

  it('fails on error rate, latency and throughput breaches', () => {
    const r = evaluate(stats, { errorRate: 0.001, p95: 50, p99: 50, avg: 10, minThroughput: 10_000 });
    expect(r.passed).toBe(false);
    expect(r.checks.filter((c) => !c.passed).map((c) => c.name)).toEqual([
      'TOTAL error rate',
      'TOTAL avg (ms)',
      'TOTAL p95 (ms)',
      'TOTAL p99 (ms)',
      'TOTAL throughput (req/s)',
    ]);
  });

  it('applies per-label thresholds', () => {
    const r = evaluate(stats, { labels: { Login: { p95: 10 }, Missing: { p95: 1 } } });
    expect(r.checks).toHaveLength(1);
    expect(r.checks[0]).toMatchObject({ name: 'Login p95 (ms)', passed: false });
  });

  it('fails when nothing was recorded', () => {
    const r = evaluate(aggregate([]), {});
    expect(r.passed).toBe(false);
  });

  it('flags regressions against a baseline, ignoring tiny absolute changes', () => {
    const ok = evaluate(stats, { regressionTolerance: 1.5 }, { baseline: { TOTAL: { p95: 80 } } });
    expect(ok.passed).toBe(true); // p95=95, limit=max(120, 105)

    const noise = evaluate(stats, { regressionTolerance: 1.1 }, { baseline: { TOTAL: { p95: 75 } } });
    expect(noise.passed).toBe(true); // limit=max(83, 100) -> 95 ok

    const bad = evaluate(stats, { regressionTolerance: 1.2 }, { baseline: { TOTAL: { p95: 30 } } });
    expect(bad.passed).toBe(false); // limit=max(36, 55) -> 95 fails
  });

  it('checks drift when maxDriftRatio is configured', () => {
    const samples = Array.from({ length: 90 }, (_, i) => sample(i * 100, i < 60 ? 10 : 50));
    const r = evaluate(aggregate(samples), { maxDriftRatio: 2 }, { samples });
    expect(r.passed).toBe(false);
  });
});

describe('report output', () => {
  it('renders a markdown table with results', () => {
    const stats = aggregate([sample(0, 10)]);
    const md = toMarkdown('load', stats, evaluate(stats, { p95: 100 }));
    expect(md).toContain('## JMeter load test: PASSED');
    expect(md).toContain('| **TOTAL** | 1 |');
    expect(md).toContain('TOTAL p95 (ms)');
  });

  it('lists the most common failures first', () => {
    const f = topFailures([sample(0, 1, 'A', false), sample(0, 1, 'B', false), sample(0, 1, 'B', false), sample(0, 1)]);
    expect(f[0][1]).toBe(2);
    expect(f).toHaveLength(2);
  });
});

describe('CLI main()', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jmeter-report-'));
  const jtl = join(dir, 'r.jtl');
  const thresholds = join(dir, 't.json');
  writeFileSync(jtl, [HEADER, ...Array.from({ length: 20 }, (_, i) => row(i * 50, 20, 'Login'))].join('\n'));
  writeFileSync(thresholds, JSON.stringify({ load: { errorRate: 0.01, p95: 100 }, strict: { p95: 5 } }));

  it('returns 0 on pass and writes summary/json/baseline files', () => {
    const summary = join(dir, 'summary.md');
    const json = join(dir, 'out.json');
    const base = join(dir, 'baseline.json');
    const code = main(['--jtl', jtl, '--profile', 'load', '--thresholds', thresholds, '--summary', summary, '--json', json, '--write-baseline', base]);
    expect(code).toBe(0);
    expect(readFileSync(summary, 'utf8')).toContain('PASSED');
    expect(JSON.parse(readFileSync(json, 'utf8')).passed).toBe(true);
    expect(JSON.parse(readFileSync(base, 'utf8')).load.TOTAL.p95).toBe(20);
  });

  it('returns 1 when thresholds are breached', () => {
    expect(main(['--jtl', jtl, '--profile', 'strict', '--thresholds', thresholds])).toBe(1);
  });

  it('returns 2 on missing arguments and throws on unknown profile', () => {
    expect(main([])).toBe(2);
    expect(() => main(['--jtl', jtl, '--profile', 'nope', '--thresholds', thresholds])).toThrow(/No thresholds/);
  });
});
