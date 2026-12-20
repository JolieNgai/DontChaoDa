#!/usr/bin/env node
// Reads a JMeter CSV results file (.jtl), computes per-request statistics, and checks them
// against the thresholds for a test profile (smoke/load/stress/soak). It can also compare
// against a stored baseline to catch performance regressions.
// Exits with code 1 when any check fails, so it can gate a CI job.
//
// Usage:
//   node scripts/jmeter-report.mjs --jtl results.jtl --profile load
//        [--thresholds performance/thresholds.json] [--baseline performance/baseline.json]
//        [--summary "$GITHUB_STEP_SUMMARY"] [--json out.json] [--write-baseline out.json]

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Parses RFC 4180 CSV (quoted fields may contain commas, quotes and newlines). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Turns JTL CSV text (with header row) into sample objects. */
export function parseJtl(text) {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  const idx = (name) => header.indexOf(name);
  const col = {
    ts: idx('timeStamp'),
    elapsed: idx('elapsed'),
    label: idx('label'),
    code: idx('responseCode'),
    success: idx('success'),
    failure: idx('failureMessage'),
  };
  for (const [k, v] of Object.entries(col)) {
    if (v === -1 && k !== 'failure') throw new Error(`JTL is missing column for "${k}"`);
  }
  return rows.map((r) => ({
    timeStamp: Number(r[col.ts]),
    elapsed: Number(r[col.elapsed]),
    label: r[col.label],
    responseCode: r[col.code],
    success: r[col.success] === 'true',
    failureMessage: col.failure === -1 ? '' : r[col.failure],
  }));
}

/** Nearest-rank percentile (same method as JMeter's aggregate report). */
export function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedValues.length);
  return sortedValues[Math.min(Math.max(rank, 1), sortedValues.length) - 1];
}

export function summarize(samples) {
  if (samples.length === 0) {
    return { count: 0, errors: 0, errorRate: 0, avg: 0, min: 0, max: 0, p50: 0, p90: 0, p95: 0, p99: 0, throughput: 0 };
  }
  const times = samples.map((s) => s.elapsed).sort((a, b) => a - b);
  // Large stress runs exceed the JS argument limit if spread into Math.min/max.
  let start = Infinity;
  let end = -Infinity;
  let errors = 0;
  for (const sample of samples) {
    start = Math.min(start, sample.timeStamp);
    end = Math.max(end, sample.timeStamp + sample.elapsed);
    if (!sample.success) errors++;
  }
  const seconds = Math.max((end - start) / 1000, 0.001);
  return {
    count: samples.length,
    errors,
    errorRate: errors / samples.length,
    avg: Math.round(times.reduce((a, b) => a + b, 0) / times.length),
    min: times[0],
    max: times[times.length - 1],
    p50: percentile(times, 50),
    p90: percentile(times, 90),
    p95: percentile(times, 95),
    p99: percentile(times, 99),
    throughput: Number((samples.length / seconds).toFixed(2)),
  };
}

/** Stats per label plus a TOTAL row. */
export function aggregate(samples) {
  const byLabel = new Map();
  for (const s of samples) {
    if (!byLabel.has(s.label)) byLabel.set(s.label, []);
    byLabel.get(s.label).push(s);
  }
  const result = {};
  for (const [label, list] of [...byLabel.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    result[label] = summarize(list);
  }
  result.TOTAL = summarize(samples);
  return result;
}

/**
 * Detects degradation over time (the main thing a soak test looks for): compares p95 of
 * the first and last thirds of the run. A ratio > 1 means later requests got slower.
 */
export function driftRatio(samples) {
  if (samples.length < 30) return 1;
  const sorted = [...samples].sort((a, b) => a.timeStamp - b.timeStamp);
  const third = Math.floor(sorted.length / 3);
  const p95Of = (list) => percentile(list.map((s) => s.elapsed).sort((a, b) => a - b), 95);
  const first = Math.max(p95Of(sorted.slice(0, third)), 1);
  const last = p95Of(sorted.slice(-third));
  return Number((last / first).toFixed(2));
}

/**
 * Checks stats against a profile's thresholds and an optional baseline.
 * thresholds: { errorRate, p95, p99, avg, minThroughput, maxDriftRatio, labels: { [label]: {...} }, regressionTolerance }
 */
export function evaluate(stats, thresholds, { samples = [], baseline = null } = {}) {
  const checks = [];
  const check = (name, actual, limit, ok) => checks.push({ name, actual, limit, passed: ok });

  const applyLimits = (label, s, t) => {
    if (!s || !t) return;
    if (t.errorRate != null) check(`${label} error rate`, pct(s.errorRate), `<= ${pct(t.errorRate)}`, s.errorRate <= t.errorRate);
    if (t.avg != null) check(`${label} avg (ms)`, s.avg, `<= ${t.avg}`, s.avg <= t.avg);
    if (t.p95 != null) check(`${label} p95 (ms)`, s.p95, `<= ${t.p95}`, s.p95 <= t.p95);
    if (t.p99 != null) check(`${label} p99 (ms)`, s.p99, `<= ${t.p99}`, s.p99 <= t.p99);
    if (t.minThroughput != null)
      check(`${label} throughput (req/s)`, s.throughput, `>= ${t.minThroughput}`, s.throughput >= t.minThroughput);
  };

  if (stats.TOTAL.count === 0) check('samples recorded', 0, '> 0', false);
  applyLimits('TOTAL', stats.TOTAL, thresholds);
  for (const [label, t] of Object.entries(thresholds.labels ?? {})) {
    if (stats[label]) applyLimits(label, stats[label], t);
  }

  if (thresholds.maxDriftRatio != null) {
    const drift = driftRatio(samples);
    check('latency drift (p95 last third / first third)', drift, `<= ${thresholds.maxDriftRatio}`, drift <= thresholds.maxDriftRatio);
  }

  if (baseline) {
    const tol = thresholds.regressionTolerance ?? 1.5;
    for (const [label, base] of Object.entries(baseline)) {
      const s = stats[label];
      if (!s || !base?.p95) continue;
      // Ignore tiny absolute differences: 2ms -> 4ms is noise, not a regression.
      const limit = Math.max(Math.round(base.p95 * tol), base.p95 + 25);
      check(`${label} p95 vs baseline (${base.p95}ms x${tol})`, s.p95, `<= ${limit}`, s.p95 <= limit);
    }
  }

  return { passed: checks.every((c) => c.passed), checks };
}

const pct = (v) => `${(v * 100).toFixed(2)}%`;

export function toMarkdown(profile, stats, result) {
  const lines = [];
  lines.push(`## JMeter ${profile} test: ${result.passed ? 'PASSED' : 'FAILED'}`);
  lines.push('');
  lines.push('| Request | Samples | Errors | Avg | p50 | p90 | p95 | p99 | Max | Throughput |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [label, s] of Object.entries(stats)) {
    const name = label === 'TOTAL' ? '**TOTAL**' : label;
    lines.push(
      `| ${name} | ${s.count} | ${s.errors} (${pct(s.errorRate)}) | ${s.avg} | ${s.p50} | ${s.p90} | ${s.p95} | ${s.p99} | ${s.max} | ${s.throughput}/s |`,
    );
  }
  lines.push('');
  lines.push('| Check | Actual | Limit | Result |');
  lines.push('|---|---:|---:|:---:|');
  for (const c of result.checks) {
    lines.push(`| ${c.name} | ${c.actual} | ${c.limit} | ${c.passed ? 'pass' : '**FAIL**'} |`);
  }
  return lines.join('\n') + '\n';
}

export function topFailures(samples, n = 5) {
  const counts = new Map();
  for (const s of samples.filter((x) => !x.success)) {
    const key = `${s.label} [${s.responseCode}] ${s.failureMessage}`.trim();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      args[key] = next && !next.startsWith('--') ? argv[++i] : true;
    }
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  const here = dirname(fileURLToPath(import.meta.url));
  const args = parseArgs(argv);
  if (!args.jtl || !args.profile) {
    console.error('Usage: jmeter-report.mjs --jtl <file> --profile <smoke|load|stress|soak> [--thresholds f] [--baseline f] [--summary f] [--json f] [--write-baseline f]');
    return 2;
  }
  const thresholdsFile = args.thresholds ?? resolve(here, '../performance/thresholds.json');
  const allThresholds = JSON.parse(readFileSync(thresholdsFile, 'utf8'));
  const thresholds = allThresholds[args.profile];
  if (!thresholds) throw new Error(`No thresholds for profile "${args.profile}" in ${thresholdsFile}`);

  const samples = parseJtl(readFileSync(args.jtl, 'utf8'));
  const stats = aggregate(samples);
  let baseline = null;
  if (args.baseline) {
    try {
      baseline = JSON.parse(readFileSync(args.baseline, 'utf8'))[args.profile] ?? null;
    } catch {
      console.warn(`Baseline ${args.baseline} not readable; skipping baseline comparison.`);
    }
  }
  const result = evaluate(stats, thresholds, { samples, baseline });
  const md = toMarkdown(args.profile, stats, result);
  console.log(md);

  const failures = topFailures(samples);
  if (failures.length) {
    console.log('Most common failures:');
    for (const [msg, n] of failures) console.log(`  ${n} x ${msg}`);
  }

  if (args.summary) appendFileSync(args.summary, md);
  if (args.json) writeFileSync(args.json, JSON.stringify({ profile: args.profile, stats, ...result }, null, 2));
  if (args['write-baseline']) {
    let existing = {};
    try {
      existing = JSON.parse(readFileSync(args['write-baseline'], 'utf8'));
    } catch {
      /* new file */
    }
    existing[args.profile] = Object.fromEntries(
      Object.entries(stats).map(([label, s]) => [label, { p95: s.p95, avg: s.avg }]),
    );
    writeFileSync(args['write-baseline'], JSON.stringify(existing, null, 2) + '\n');
    console.log(`Baseline for "${args.profile}" written to ${args['write-baseline']}`);
  }
  return result.passed ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = main();
}
