#!/usr/bin/env node
// Orchestrator: runs the unit, integration, E2E, and visual tiers end-to-end,
// captures their JSON output, normalizes the results, and writes a
// self-contained HTML report to tests/reports/.
//
// Usage:
//   node tests/reporter/build-report.mjs              # default: brings harness up, builds packages (turbo-cached), runs all 4 tiers
//   node tests/reporter/build-report.mjs --teardown   # tear down harness when done
//   node tests/reporter/build-report.mjs --no-harness # skip integration tier
//   node tests/reporter/build-report.mjs --no-e2e     # skip Playwright E2E + Visual tiers (and auto-build)
//   node tests/reporter/build-report.mjs --no-build   # skip automatic `npm run build` before Playwright tiers (fails if dist is missing)
//
// Exit code is 0 only if every executed tier passed AND no required tier was
// skipped due to a failed precondition.

import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderReportHtml } from './render-html.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const REPORTS_DIR = join(REPO_ROOT, 'tests', 'reports');
const CACHE_DIR = join(REPORTS_DIR, '.cache');
const USAGE =
  'Usage: node tests/reporter/build-report.mjs [--no-harness] [--no-e2e] [--no-build] [--teardown]';

export const REQUIRED_BUILD_ARTIFACTS = [
  { label: 'packages/main/dist/index.js', relPath: join('packages', 'main', 'dist', 'index.js') },
  { label: 'packages/preload/dist/index.js', relPath: join('packages', 'preload', 'dist', 'index.js') },
  {
    label: 'packages/renderer/dist/browser/index.html',
    relPath: join('packages', 'renderer', 'dist', 'browser', 'index.html'),
  },
];

export async function runFullReport(args, deps = {}) {
  const {
    repoRoot = REPO_ROOT,
    reportsDir = REPORTS_DIR,
    cacheDir = CACHE_DIR,
    runFn = run,
    getGitContextFn = () => getGitContext(repoRoot),
    ensureHarnessUpFn = () => ensureHarnessUp(repoRoot, runFn, log),
    tearDownHarnessFn = () => tearDownHarness(repoRoot, runFn, log, logError),
    log = console.log,
    logError = console.error,
  } = deps;

  await mkdir(cacheDir, { recursive: true });

  const startedAt = Date.now();
  const git = await getGitContextFn();

  log('▶ MJ Forge regression run starting');
  log(`  git: ${git.branch}@${git.commit}${git.dirty ? ' (dirty)' : ''}`);

  const tiers = [];

  // Tier 1: unit
  const unitResult = await runVitestTier({
    label: 'Unit',
    configFlag: [],
    cacheFile: join(cacheDir, 'unit.json'),
    repoRoot,
    runFn,
    log,
  });
  tiers.push(unitResult);

  // Tier 2: integration (skippable via --no-harness)
  if (args.harness) {
    await ensureHarnessUpFn();
    const integrationResult = await runVitestTier({
      label: 'Integration',
      configFlag: ['--config', 'vitest.integration.config.ts'],
      cacheFile: join(cacheDir, 'integration.json'),
      repoRoot,
      runFn,
      log,
    });
    tiers.push(integrationResult);
  } else {
    tiers.push(
      makePendingTier({
        label: 'Integration',
        tierKey: 'integration',
        note: 'Skipped via --no-harness (Docker network not started).',
        preconditionFailed: false,
        repoRoot,
      }),
    );
  }

  // Tiers 3 & 4: E2E + Visual regression (Playwright + Electron)
  if (args.e2e) {
    let buildError = null;
    if (args.build) {
      const buildResult = await ensureAppBuilt({ repoRoot, runFn, log });
      if (!buildResult.ok) {
        buildError = buildResult.reason;
      }
    } else {
      const missing = getMissingBuildArtifacts(repoRoot);
      if (missing.length > 0) {
        buildError = `Missing build outputs (${missing.join(', ')}) with --no-build. Run \`npm run build\` first or omit --no-build.`;
      }
    }

    if (buildError) {
      const note = `Skipped — ${buildError}`;
      tiers.push(
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note,
          preconditionFailed: true,
          repoRoot,
        }),
      );
      tiers.push(
        makePendingTier({
          label: 'Visual regression',
          tierKey: 'visual',
          note,
          preconditionFailed: true,
          repoRoot,
        }),
      );
    } else {
      tiers.push(
        await runPlaywrightTier({
          label: 'E2E (Playwright + Electron)',
          project: 'e2e',
          cacheName: 'e2e.json',
          repoRoot,
          cacheDir,
          runFn,
          log,
        }),
      );
      tiers.push(
        await runPlaywrightTier({
          label: 'Visual regression',
          project: 'visual',
          cacheName: 'visual.json',
          repoRoot,
          cacheDir,
          runFn,
          log,
        }),
      );
    }
  } else {
    tiers.push(
      makePendingTier({
        label: 'E2E (Playwright + Electron)',
        tierKey: 'e2e',
        note: 'Skipped via --no-e2e.',
        preconditionFailed: false,
        repoRoot,
      }),
    );
    tiers.push(
      makePendingTier({
        label: 'Visual regression',
        tierKey: 'visual',
        note: 'Skipped via --no-e2e.',
        preconditionFailed: false,
        repoRoot,
      }),
    );
  }

  const durationMs = Date.now() - startedAt;
  const totals = aggregateTotals(tiers);
  const exitCode = computeExitCode(totals, tiers);
  const resultLine = formatResultLine(totals, durationMs, tiers);

  const report = { startedAt, durationMs, git, totals, tiers };
  const html = renderReportHtml(report);
  const reportPath = await writeReport(html, startedAt, reportsDir);

  log('');
  log(resultLine);
  if (exitCode !== 0 && totals.failed === 0) {
    logError('▶ Failing run: required tier(s) could not run due to failed preconditions.');
  }
  log(`▶ Report: ${reportPath}`);
  log(`         file://${reportPath}`);

  if (args.teardown) {
    await tearDownHarnessFn();
  }

  return { exitCode, totals, tiers, report, reportPath, resultLine };
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err?.message ?? String(err));
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const outcome = await runFullReport(args);
  return outcome.exitCode;
}

// ---- args ----

export function parseArgs(argv) {
  const args = { harness: true, teardown: false, e2e: true, build: true, help: false };
  for (const a of argv) {
    if (a === '--no-harness') args.harness = false;
    else if (a === '--no-e2e') args.e2e = false;
    else if (a === '--no-build') args.build = false;
    else if (a === '--teardown') args.teardown = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown flag: ${a}`);
  }
  return args;
}

// ---- pending tier accounting & summary ----

function countSpecFilesRecursive(dir, excludeDirNames = new Set()) {
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (excludeDirNames.has(entry.name)) continue;
      count += countSpecFilesRecursive(join(dir, entry.name), excludeDirNames);
    } else if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
      count += 1;
    }
  }
  return count;
}

export function countTierSuites(tierKey, repoRoot = REPO_ROOT) {
  if (tierKey === 'integration') {
    return countSpecFilesRecursive(join(repoRoot, 'tests', 'integration'));
  }
  if (tierKey === 'e2e') {
    return countSpecFilesRecursive(join(repoRoot, 'tests', 'e2e'), new Set(['visual']));
  }
  if (tierKey === 'visual') {
    return countSpecFilesRecursive(join(repoRoot, 'tests', 'e2e', 'visual'));
  }
  return 0;
}

export function makePendingTier({
  label,
  tierKey,
  note,
  preconditionFailed = false,
  repoRoot = REPO_ROOT,
  suiteCount,
}) {
  const skippedSuites = suiteCount ?? Math.max(1, countTierSuites(tierKey, repoRoot));
  return {
    label,
    status: 'pending',
    note,
    preconditionFailed,
    skippedSuites,
    totals: { passed: 0, failed: 0, skipped: skippedSuites, total: skippedSuites },
  };
}

export function computeExitCode(totals, tiers) {
  if (totals.failed > 0) return 1;
  if (tiers.some((t) => t.preconditionFailed)) return 1;
  return 0;
}

export function formatResultLine(totals, durationMs, tiers) {
  const base = `▶ Result: ${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped (${formatMs(durationMs)})`;
  const pending = tiers.filter((t) => t.status === 'pending');
  if (pending.length === 0) return base;

  const grouped = new Map();
  for (const t of pending) {
    const note = t.note ?? 'Skipped.';
    if (!grouped.has(note)) grouped.set(note, []);
    const count = t.skippedSuites ?? t.totals?.skipped ?? 1;
    grouped.get(note).push(`${t.label} (${count} ${count === 1 ? 'suite' : 'suites'})`);
  }
  const details = Array.from(grouped.entries())
    .map(([note, tierList]) => `${tierList.join(', ')} [${note}]`)
    .join('; ');

  return `${base} — ${pending.length} ${pending.length === 1 ? 'tier' : 'tiers'} skipped: ${details}`;
}

// ---- git ----

async function getGitContext(repoRoot = REPO_ROOT) {
  const branch = (await runCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot)).stdout.trim();
  const commit = (await runCapture('git', ['rev-parse', '--short', 'HEAD'], repoRoot)).stdout.trim();
  const dirty = (await runCapture('git', ['status', '--porcelain'], repoRoot)).stdout.trim().length > 0;
  return { branch, commit, dirty };
}

// ---- harness ----

async function ensureHarnessUp(repoRoot = REPO_ROOT, runFn = run, log = console.log) {
  log('▶ Bringing test harness up (idempotent)…');
  const ensureKey = await runFn('node', ['tests/scripts/ensure-ssh-key.mjs'], repoRoot);
  if (ensureKey.code !== 0) throw new Error('ensure-ssh-key.mjs failed');

  const up = await runFn(
    'docker',
    ['compose', '-f', 'tests/docker-compose.test.yml', 'up', '-d', '--wait'],
    repoRoot,
  );
  if (up.code !== 0) throw new Error('docker compose up --wait failed');
}

async function tearDownHarness(
  repoRoot = REPO_ROOT,
  runFn = run,
  log = console.log,
  logError = console.error,
) {
  log('▶ Tearing harness down…');
  const down = await runFn(
    'docker',
    ['compose', '-f', 'tests/docker-compose.test.yml', 'down', '-v'],
    repoRoot,
  );
  if (down.code !== 0) logError('docker compose down -v failed (continuing)');
}

// ---- auto-build for Playwright tiers ----

export function getMissingBuildArtifacts(repoRoot = REPO_ROOT) {
  return REQUIRED_BUILD_ARTIFACTS.filter(({ relPath }) => !existsSync(join(repoRoot, relPath))).map(
    ({ label }) => label,
  );
}

export async function ensureAppBuilt({ repoRoot = REPO_ROOT, runFn = run, log = console.log } = {}) {
  log('▶ Building packages for Playwright tiers (npm run build)…');
  let result;
  try {
    result = await runFn('npm', ['run', 'build'], repoRoot);
  } catch (err) {
    return {
      ok: false,
      code: 1,
      missing: getMissingBuildArtifacts(repoRoot),
      reason: `Auto-build (\`npm run build\`) failed to start: ${err?.message ?? err}.`,
    };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      code: result.code,
      missing: getMissingBuildArtifacts(repoRoot),
      reason: `Auto-build (\`npm run build\`) failed with exit code ${result.code}.`,
    };
  }
  const missing = getMissingBuildArtifacts(repoRoot);
  if (missing.length > 0) {
    return {
      ok: false,
      code: 0,
      missing,
      reason: `Auto-build (\`npm run build\`) succeeded, but required outputs are still missing: ${missing.join(', ')}.`,
    };
  }
  return { ok: true, code: 0, missing: [] };
}

// ---- vitest tier runner ----

async function runVitestTier({
  label,
  configFlag,
  cacheFile,
  repoRoot = REPO_ROOT,
  runFn = run,
  log = console.log,
}) {
  log(`▶ Running ${label} tests…`);
  await rm(cacheFile, { force: true });
  const startedAt = Date.now();
  const args = [
    'vitest', 'run',
    ...configFlag,
    '--reporter=verbose',
    '--reporter=json',
    `--outputFile=${cacheFile}`,
  ];
  const { code } = await runFn('npx', args, repoRoot);
  const durationMs = Date.now() - startedAt;

  if (!existsSync(cacheFile)) {
    return {
      label,
      status: 'failed',
      durationMs,
      totals: { passed: 0, failed: 1, skipped: 0, total: 1 },
      suites: [{
        name: '<no JSON output>',
        durationMs,
        totals: { passed: 0, failed: 1, skipped: 0, total: 1 },
        tests: [{
          fullName: 'vitest produced no JSON output',
          status: 'failed',
          durationMs,
          failureMessages: [`Expected JSON at ${cacheFile} but it was not written. Check stdout above.`],
        }],
      }],
    };
  }

  const json = JSON.parse(await readFile(cacheFile, 'utf8'));
  const tier = normalizeVitestJson(label, json, repoRoot);
  // If vitest itself failed but reported zero failures (e.g. crash), surface as failure.
  if (code !== 0 && tier.totals.failed === 0) {
    tier.status = 'failed';
    tier.totals.failed = 1;
    tier.totals.total += 1;
    tier.suites.unshift({
      name: '<runner exit>',
      durationMs: 0,
      totals: { passed: 0, failed: 1, skipped: 0, total: 1 },
      tests: [{
        fullName: 'vitest exited with non-zero status',
        status: 'failed',
        durationMs: 0,
        failureMessages: [`vitest exited with code ${code} despite reporting no test failures.`],
      }],
    });
  }
  return tier;
}

// ---- playwright tier ----

async function runPlaywrightTier({
  label,
  project,
  cacheName,
  repoRoot = REPO_ROOT,
  cacheDir = CACHE_DIR,
  runFn = run,
  log = console.log,
}) {
  const missing = getMissingBuildArtifacts(repoRoot);
  if (missing.length > 0) {
    return makePendingTier({
      label,
      tierKey: project,
      note: `Skipped — missing build outputs (${missing.join(', ')}). Run \`npm run build\` first.`,
      preconditionFailed: true,
      repoRoot,
    });
  }
  const cacheFile = join(cacheDir, cacheName);
  await rm(cacheFile, { force: true });
  log(`▶ Running ${label}…`);
  const startedAt = Date.now();
  const { code } = await runFn(
    'npx',
    [
      'playwright', 'test',
      `--project=${project}`,
      `--reporter=list,json`,
      `--output=${join(cacheDir, 'playwright-' + project)}`,
    ],
    repoRoot,
    { PLAYWRIGHT_JSON_OUTPUT_FILE: cacheFile },
  );
  const durationMs = Date.now() - startedAt;

  if (!existsSync(cacheFile)) {
    return {
      label,
      status: 'failed',
      durationMs,
      totals: { passed: 0, failed: 1, skipped: 0, total: 1 },
      suites: [{
        name: '<no JSON output>',
        durationMs,
        totals: { passed: 0, failed: 1, skipped: 0, total: 1 },
        tests: [{
          fullName: 'playwright produced no JSON output',
          status: 'failed',
          durationMs,
          failureMessages: [`Expected JSON at ${cacheFile} but it was not written.`],
        }],
      }],
    };
  }
  const json = JSON.parse(await readFile(cacheFile, 'utf8'));
  const tier = normalizePlaywrightJson(label, json, repoRoot);
  if (code !== 0 && tier.totals.failed === 0) {
    tier.status = 'failed';
    tier.totals.failed = 1;
    tier.totals.total += 1;
    tier.suites.unshift({
      name: '<runner exit>',
      durationMs: 0,
      totals: { passed: 0, failed: 1, skipped: 0, total: 1 },
      tests: [{
        fullName: 'playwright exited with non-zero status',
        status: 'failed',
        durationMs: 0,
        failureMessages: [`playwright exited with code ${code} despite reporting no test failures.`],
      }],
    });
  }
  return tier;
}

function normalizePlaywrightJson(label, json, repoRoot = REPO_ROOT) {
  // Playwright JSON nests: suites[file].(suites[describe])*.specs[spec].tests[].results[]
  // Walk recursively and collect a flat list of (file, fullTitle, result).
  const flat = [];
  walkSuites(json.suites ?? [], [], flat, repoRoot);
  // Group by file.
  const byFile = new Map();
  for (const item of flat) {
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }
  const suites = [];
  let tierDuration = 0;
  for (const [file, items] of byFile) {
    let suiteDuration = 0;
    const tests = items.map((it) => {
      suiteDuration += it.durationMs;
      return {
        fullName: it.fullName,
        status: it.status,
        durationMs: it.durationMs,
        failureMessages: it.failureMessages,
        screenshots: it.screenshots,
      };
    });
    tierDuration += suiteDuration;
    suites.push({
      name: relative(repoRoot, file),
      durationMs: suiteDuration,
      totals: countByStatus(tests),
      tests,
    });
  }
  const totals = {
    passed: json.stats?.expected ?? 0,
    failed: json.stats?.unexpected ?? 0,
    skipped: json.stats?.skipped ?? 0,
    total: 0,
  };
  totals.total = totals.passed + totals.failed + totals.skipped;
  return {
    label,
    status: totals.failed > 0 ? 'failed' : 'ok',
    durationMs: json.stats?.duration ?? tierDuration,
    totals,
    suites,
  };
}

function walkSuites(suites, ancestors, out, repoRoot = REPO_ROOT) {
  for (const s of suites) {
    const trail = s.title ? [...ancestors, s.title] : ancestors;
    for (const spec of s.specs ?? []) {
      const fullName = [...trail, spec.title].filter(Boolean).join(' > ');
      // Each spec.tests[i] is a parameterized variant (we have one each).
      const test = spec.tests?.[0];
      const result = test?.results?.[0];
      const status = normalizePwStatus(result?.status);
      const file = spec.file ?? s.file ?? '';
      out.push({
        file,
        fullName,
        status,
        durationMs: result?.duration ?? 0,
        failureMessages: (result?.errors ?? []).map((e) => e?.message ?? String(e)),
        // For visual specs, embed the relevant PNGs as base64 so the static
        // HTML report stays self-contained (no /snapshots route to fetch from).
        // Playwright JSON file paths are relative to testDir (tests/e2e), so
        // visual specs arrive as "visual/<spec>.spec.ts" — match accordingly.
        screenshots: /^visual\//.test(file)
          ? collectStaticScreenshots(file, spec.title, result, repoRoot)
          : undefined,
      });
    }
    if (s.suites?.length) walkSuites(s.suites, trail, out, repoRoot);
  }
}

function snapshotNameFromTitle(title) {
  return String(title).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.png';
}

function fileToDataUrl(absPath) {
  if (!absPath || !existsSync(absPath)) return null;
  try {
    return 'data:image/png;base64,' + readFileSync(absPath).toString('base64');
  } catch (err) {
    console.warn(`[build-report] failed to inline ${absPath}: ${err?.message ?? err}`);
    return null;
  }
}

function collectStaticScreenshots(specFile, title, result, repoRoot = REPO_ROOT) {
  const out = {};
  const specName = specFile.split('/').pop() || 'spec';
  const snapshotRoot = join(repoRoot, 'tests', '__snapshots__', 'visual');
  const baselineAbs = join(snapshotRoot, specName, snapshotNameFromTitle(title));
  const baseline = fileToDataUrl(baselineAbs);
  if (baseline) out.baseline = baseline;
  for (const a of result?.attachments ?? []) {
    if (!a?.path || !a?.name) continue;
    if (a.name.endsWith('-actual')) {
      const url = fileToDataUrl(a.path);
      if (url) out.actual = url;
    } else if (a.name.endsWith('-diff')) {
      const url = fileToDataUrl(a.path);
      if (url) out.diff = url;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizePwStatus(s) {
  if (s === 'passed') return 'passed';
  if (s === 'failed' || s === 'timedOut' || s === 'interrupted') return 'failed';
  if (s === 'skipped') return 'skipped';
  return 'failed';
}

// ---- normalizers ----

function normalizeVitestJson(label, json, repoRoot = REPO_ROOT) {
  const suites = (json.testResults ?? []).map((file) => {
    const tests = (file.assertionResults ?? []).map((t) => ({
      fullName: t.fullName,
      status: t.status === 'pending' ? 'skipped' : t.status,
      durationMs: t.duration,
      failureMessages: t.failureMessages ?? [],
    }));
    const totals = countByStatus(tests);
    return {
      name: relative(repoRoot, file.name),
      durationMs: file.endTime - file.startTime,
      totals,
      tests,
    };
  });
  const totals = {
    passed: json.numPassedTests ?? 0,
    failed: json.numFailedTests ?? 0,
    skipped: (json.numPendingTests ?? 0) + (json.numTodoTests ?? 0),
    total: json.numTotalTests ?? 0,
  };
  return {
    label,
    status: totals.failed > 0 ? 'failed' : 'ok',
    durationMs: suites.reduce((acc, s) => acc + (s.durationMs || 0), 0),
    totals,
    suites,
  };
}

function countByStatus(tests) {
  const totals = { passed: 0, failed: 0, skipped: 0, total: tests.length };
  for (const t of tests) {
    if (t.status === 'passed') totals.passed += 1;
    else if (t.status === 'failed') totals.failed += 1;
    else totals.skipped += 1;
  }
  return totals;
}

export function aggregateTotals(tiers) {
  const totals = { passed: 0, failed: 0, skipped: 0, total: 0 };
  for (const t of tiers) {
    if (t.totals) {
      totals.passed += t.totals.passed;
      totals.failed += t.totals.failed;
      totals.skipped += t.totals.skipped;
      totals.total += t.totals.total;
    } else if (t.status === 'pending') {
      const skippedCount = Math.max(1, t.skippedSuites ?? 1);
      totals.skipped += skippedCount;
      totals.total += skippedCount;
    }
  }
  return totals;
}

// ---- write ----

async function writeReport(html, startedAt, reportsDir = REPORTS_DIR) {
  await mkdir(reportsDir, { recursive: true });
  const ts = new Date(startedAt).toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
  const versioned = join(reportsDir, `report-${ts}.html`);
  const latest = join(reportsDir, 'latest.html');
  await writeFile(versioned, html, 'utf8');
  await copyFile(versioned, latest);
  return versioned;
}

// ---- shell helpers ----

function run(cmd, args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      cwd,
      env: { ...process.env, ...env },
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code: code ?? 1 }));
  });
}

function runCapture(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function formatMs(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('▶ build-report.mjs crashed:', err);
      process.exit(2);
    });
}
