import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseArgs,
  countTierSuites,
  makePendingTier,
  aggregateTotals,
  computeExitCode,
  formatResultLine,
  getMissingBuildArtifacts,
  ensureAppBuilt,
  runFullReport,
} from './build-report.mjs';
import { renderReportHtml } from './render-html.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

function writeFileEnsureDir(filePath, content = '') {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function createTempRepo({ withDist = false, integrationSpecs = 2, e2eSpecs = 3, visualSpecs = 2 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'forge-build-report-test-'));
  for (let i = 1; i <= integrationSpecs; i++) {
    writeFileEnsureDir(join(root, 'tests', 'integration', `suite-${i}.spec.ts`), '// integration');
  }
  for (let i = 1; i <= e2eSpecs; i++) {
    writeFileEnsureDir(join(root, 'tests', 'e2e', `e2e-${i}.spec.ts`), '// e2e');
  }
  for (let i = 1; i <= visualSpecs; i++) {
    writeFileEnsureDir(join(root, 'tests', 'e2e', 'visual', `vis-${i}.spec.ts`), '// visual');
  }
  if (withDist) {
    createDistArtifacts(root);
  }
  return root;
}

function createDistArtifacts(root) {
  writeFileEnsureDir(join(root, 'packages', 'main', 'dist', 'index.js'), '// main');
  writeFileEnsureDir(join(root, 'packages', 'preload', 'dist', 'index.js'), '// preload');
  writeFileEnsureDir(
    join(root, 'packages', 'renderer', 'dist', 'browser', 'index.html'),
    '<html></html>',
  );
}

function makeFakeVitestJson({ passed = 5, failed = 0, skipped = 0 } = {}) {
  const assertions = [];
  for (let i = 0; i < passed; i++) {
    assertions.push({ fullName: `unit test pass ${i + 1}`, status: 'passed', duration: 5, failureMessages: [] });
  }
  for (let i = 0; i < failed; i++) {
    assertions.push({
      fullName: `unit test fail ${i + 1}`,
      status: 'failed',
      duration: 5,
      failureMessages: ['boom'],
    });
  }
  for (let i = 0; i < skipped; i++) {
    assertions.push({ fullName: `unit test skip ${i + 1}`, status: 'pending', duration: 0, failureMessages: [] });
  }
  return {
    numPassedTests: passed,
    numFailedTests: failed,
    numPendingTests: skipped,
    numTodoTests: 0,
    numTotalTests: passed + failed + skipped,
    testResults: [
      {
        name: join(REPO_ROOT, 'packages', 'main', 'src', 'sample.spec.ts'),
        startTime: 1000,
        endTime: 1050,
        assertionResults: assertions,
      },
    ],
  };
}

function makeFakePlaywrightJson(project, { expected = 3, unexpected = 0, skipped = 0 } = {}) {
  const file = project === 'visual' ? 'visual/welcome.spec.ts' : 'shell.spec.ts';
  const specs = [];
  for (let i = 0; i < expected; i++) {
    specs.push({
      title: `${project} pass ${i + 1}`,
      file,
      tests: [{ results: [{ status: 'passed', duration: 25, errors: [] }] }],
    });
  }
  for (let i = 0; i < unexpected; i++) {
    specs.push({
      title: `${project} fail ${i + 1}`,
      file,
      tests: [{ results: [{ status: 'failed', duration: 25, errors: [{ message: 'mismatch' }] }] }],
    });
  }
  for (let i = 0; i < skipped; i++) {
    specs.push({
      title: `${project} skip ${i + 1}`,
      file,
      tests: [{ results: [{ status: 'skipped', duration: 0, errors: [] }] }],
    });
  }
  return {
    stats: { expected, unexpected, skipped, duration: 100 },
    suites: [{ title: file, file, specs }],
  };
}

describe('tests/reporter/build-report.mjs', () => {
  const tempDirs = [];
  const trackTempDir = (dir) => {
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  describe('parseArgs', () => {
    it('enables harness, e2e, and auto-build by default', () => {
      expect(parseArgs([])).toEqual({
        harness: true,
        teardown: false,
        e2e: true,
        build: true,
        help: false,
      });
    });

    it('parses --no-harness, --no-e2e, --no-build, --teardown, and --help', () => {
      expect(parseArgs(['--no-harness', '--no-e2e', '--no-build', '--teardown'])).toEqual({
        harness: false,
        teardown: true,
        e2e: false,
        build: false,
        help: false,
      });
      expect(parseArgs(['--help']).help).toBe(true);
      expect(parseArgs(['-h']).help).toBe(true);
    });

    it('throws on unknown flags', () => {
      expect(() => parseArgs(['--bogus'])).toThrow(/unknown flag: --bogus/);
    });
  });

  describe('countTierSuites & makePendingTier', () => {
    it('discovers real spec files in the repository for integration, e2e (excluding visual), and visual', () => {
      expect(countTierSuites('integration', REPO_ROOT)).toBeGreaterThan(0);
      expect(countTierSuites('e2e', REPO_ROOT)).toBeGreaterThan(0);
      expect(countTierSuites('visual', REPO_ROOT)).toBeGreaterThan(0);
    });

    it('separates visual specs from e2e specs in a temp workspace', () => {
      const root = trackTempDir(createTempRepo({ integrationSpecs: 2, e2eSpecs: 5, visualSpecs: 3 }));
      expect(countTierSuites('integration', root)).toBe(2);
      expect(countTierSuites('e2e', root)).toBe(5);
      expect(countTierSuites('visual', root)).toBe(3);
    });

    it('never produces 0 skipped suites even when a tier directory has no specs', () => {
      const root = trackTempDir(createTempRepo({ integrationSpecs: 0, e2eSpecs: 0, visualSpecs: 0 }));
      const tier = makePendingTier({
        label: 'E2E (Playwright + Electron)',
        tierKey: 'e2e',
        note: 'Skipped via --no-e2e.',
        repoRoot: root,
      });
      expect(tier.skippedSuites).toBe(1);
      expect(tier.totals).toEqual({ passed: 0, failed: 0, skipped: 1, total: 1 });
    });
  });

  describe('aggregateTotals', () => {
    it('counts pending-tier suites in the skipped total so skipped is never 0 when tiers did not run', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', totals: { passed: 358, failed: 0, skipped: 0, total: 358 } },
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note: 'Skipped — build failed.',
          preconditionFailed: true,
          suiteCount: 16,
        }),
        makePendingTier({
          label: 'Visual regression',
          tierKey: 'visual',
          note: 'Skipped — build failed.',
          preconditionFailed: true,
          suiteCount: 4,
        }),
      ];
      expect(aggregateTotals(tiers)).toEqual({
        passed: 358,
        failed: 0,
        skipped: 20,
        total: 378,
      });
    });

    it('falls back to counting raw pending tiers without totals as at least 1 skipped', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', totals: { passed: 10, failed: 0, skipped: 0, total: 10 } },
        { label: 'E2E (Playwright + Electron)', status: 'pending', note: 'Skipped' },
      ];
      expect(aggregateTotals(tiers)).toEqual({
        passed: 10,
        failed: 0,
        skipped: 1,
        total: 11,
      });
    });
  });

  describe('computeExitCode', () => {
    it('returns 0 when all executed tiers pass and no required tier failed a precondition', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', totals: { passed: 10, failed: 0, skipped: 0, total: 10 } },
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note: 'Skipped via --no-e2e.',
          preconditionFailed: false,
          suiteCount: 3,
        }),
      ];
      expect(computeExitCode(aggregateTotals(tiers), tiers)).toBe(0);
    });

    it('returns 1 when a required tier was skipped due to a failed precondition even with 0 test failures', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', totals: { passed: 358, failed: 0, skipped: 0, total: 358 } },
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note: 'Skipped — auto-build failed.',
          preconditionFailed: true,
          suiteCount: 16,
        }),
      ];
      expect(computeExitCode(aggregateTotals(tiers), tiers)).toBe(1);
    });

    it('returns 1 when any test failed', () => {
      const tiers = [
        { label: 'Unit', status: 'failed', totals: { passed: 9, failed: 1, skipped: 0, total: 10 } },
      ];
      expect(computeExitCode(aggregateTotals(tiers), tiers)).toBe(1);
    });
  });

  describe('formatResultLine', () => {
    it('prints clean summary without skip note when every tier executed', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', totals: { passed: 100, failed: 0, skipped: 0, total: 100 } },
      ];
      const line = formatResultLine(aggregateTotals(tiers), 11340, tiers);
      expect(line).toBe('▶ Result: 100 passed, 0 failed, 0 skipped (11.34s)');
    });

    it('prints non-zero skipped count and skip note on the Result line when tiers were skipped', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', totals: { passed: 358, failed: 0, skipped: 0, total: 358 } },
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note: 'Skipped — Auto-build (`npm run build`) failed with exit code 1.',
          preconditionFailed: true,
          suiteCount: 16,
        }),
        makePendingTier({
          label: 'Visual regression',
          tierKey: 'visual',
          note: 'Skipped — Auto-build (`npm run build`) failed with exit code 1.',
          preconditionFailed: true,
          suiteCount: 4,
        }),
      ];
      const line = formatResultLine(aggregateTotals(tiers), 11340, tiers);
      expect(line).toContain('358 passed, 0 failed, 20 skipped (11.34s)');
      expect(line).toContain('2 tiers skipped');
      expect(line).toContain('E2E (Playwright + Electron) (16 suites)');
      expect(line).toContain('Visual regression (4 suites)');
      expect(line).toContain('Auto-build (`npm run build`) failed with exit code 1.');
      expect(line).not.toMatch(/\b0 skipped\b/);
    });

    it('lists separate skip reasons when skipped tiers have different notes', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', totals: { passed: 100, failed: 0, skipped: 0, total: 100 } },
        makePendingTier({
          label: 'Integration',
          tierKey: 'integration',
          note: 'Skipped via --no-harness (Docker network not started).',
          preconditionFailed: false,
          suiteCount: 7,
        }),
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note: 'Skipped via --no-e2e.',
          preconditionFailed: false,
          suiteCount: 16,
        }),
      ];
      const line = formatResultLine(aggregateTotals(tiers), 5200, tiers);
      expect(line).toContain('100 passed, 0 failed, 23 skipped (5.20s)');
      expect(line).toContain('2 tiers skipped');
      expect(line).toContain('Integration (7 suites) [Skipped via --no-harness (Docker network not started).]');
      expect(line).toContain('E2E (Playwright + Electron) (16 suites) [Skipped via --no-e2e.]');
    });
  });

  describe('getMissingBuildArtifacts & ensureAppBuilt', () => {
    it('detects missing main, preload, and renderer dist files', () => {
      const root = trackTempDir(createTempRepo({ withDist: false }));
      expect(getMissingBuildArtifacts(root)).toEqual([
        'packages/main/dist/index.js',
        'packages/preload/dist/index.js',
        'packages/renderer/dist/browser/index.html',
      ]);

      createDistArtifacts(root);
      expect(getMissingBuildArtifacts(root)).toEqual([]);
    });

    it('runs npm run build and succeeds when artifacts exist afterward', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false }));
      const calls = [];
      const result = await ensureAppBuilt({
        repoRoot: root,
        log: () => {},
        runFn: async (cmd, args, cwd) => {
          calls.push({ cmd, args, cwd });
          createDistArtifacts(root);
          return { code: 0 };
        },
      });
      expect(calls).toEqual([{ cmd: 'npm', args: ['run', 'build'], cwd: root }]);
      expect(result).toEqual({ ok: true, code: 0, missing: [] });
    });

    it('returns ok: false without throwing when npm run build fails', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false }));
      const result = await ensureAppBuilt({
        repoRoot: root,
        log: () => {},
        runFn: async () => ({ code: 2 }),
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe(2);
      expect(result.reason).toContain('exit code 2');
    });

    it('returns ok: false when npm run build exits 0 yet dist outputs are still missing', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false }));
      const result = await ensureAppBuilt({
        repoRoot: root,
        log: () => {},
        runFn: async () => ({ code: 0 }),
      });
      expect(result.ok).toBe(false);
      expect(result.missing.length).toBe(3);
      expect(result.reason).toContain('packages/main/dist/index.js');
    });

    it('returns ok: false when spawning npm throws an error', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false }));
      const result = await ensureAppBuilt({
        repoRoot: root,
        log: () => {},
        runFn: async () => {
          throw new Error('spawn npm ENOENT');
        },
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('spawn npm ENOENT');
    });
  });

  describe('runFullReport orchestration', () => {
    let logs;
    beforeEach(() => {
      logs = [];
    });

    function createOrchestratorDeps(root, { buildBehavior = 'succeed', unitPassed = 12 } = {}) {
      const calls = [];
      const reportsDir = join(root, 'tests', 'reports');
      const cacheDir = join(reportsDir, '.cache');

      const runFn = async (cmd, args, cwd, env = {}) => {
        calls.push({ cmd, args, cwd, env });
        if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build') {
          if (buildBehavior === 'succeed') {
            createDistArtifacts(root);
            return { code: 0 };
          }
          if (buildBehavior === 'fail') {
            return { code: 1 };
          }
          if (buildBehavior === 'empty-success') {
            return { code: 0 };
          }
        }
        if (cmd === 'npx' && args[0] === 'vitest') {
          const outArg = args.find((a) => a.startsWith('--outputFile='));
          const outFile = outArg.slice('--outputFile='.length);
          writeFileEnsureDir(outFile, JSON.stringify(makeFakeVitestJson({ passed: unitPassed })));
          return { code: 0 };
        }
        if (cmd === 'npx' && args[0] === 'playwright') {
          const projArg = args.find((a) => a.startsWith('--project='));
          const project = projArg.slice('--project='.length);
          const outFile = env.PLAYWRIGHT_JSON_OUTPUT_FILE;
          writeFileEnsureDir(outFile, JSON.stringify(makeFakePlaywrightJson(project, { expected: 2 })));
          return { code: 0 };
        }
        return { code: 0 };
      };

      return {
        calls,
        deps: {
          repoRoot: root,
          reportsDir,
          cacheDir,
          runFn,
          getGitContextFn: async () => ({ branch: 'factory/swf-ds65-43', commit: 'abc1234', dirty: false }),
          ensureHarnessUpFn: async () => {
            calls.push({ cmd: 'harness', args: ['up'] });
          },
          tearDownHarnessFn: async () => {
            calls.push({ cmd: 'harness', args: ['down'] });
          },
          log: (msg) => logs.push(msg),
          logError: (msg) => logs.push(msg),
        },
      };
    }

    it('auto-builds missing dist before Playwright tiers and runs all 4 tiers green (self-healing default)', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false, e2eSpecs: 3, visualSpecs: 2 }));
      const { calls, deps } = createOrchestratorDeps(root, { buildBehavior: 'succeed', unitPassed: 10 });

      const outcome = await runFullReport(parseArgs([]), deps);

      expect(outcome.exitCode).toBe(0);
      expect(outcome.totals).toEqual({ passed: 24, failed: 0, skipped: 0, total: 24 });
      expect(calls.some((c) => c.cmd === 'npm' && c.args.join(' ') === 'run build')).toBe(true);
      expect(existsSync(join(root, 'tests', 'reports', '.cache', 'e2e.json'))).toBe(true);
      expect(existsSync(join(root, 'tests', 'reports', '.cache', 'visual.json'))).toBe(true);
      expect(outcome.resultLine).toContain('24 passed, 0 failed, 0 skipped');
    });

    it('exits non-zero with honest skipped count, Result skip note, and HTML report when auto-build fails', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false, e2eSpecs: 4, visualSpecs: 2 }));
      const { calls, deps } = createOrchestratorDeps(root, { buildBehavior: 'fail', unitPassed: 10 });

      const outcome = await runFullReport(parseArgs(['--teardown']), deps);

      expect(outcome.exitCode).toBe(1);
      // Unit (10) + Integration (10) passed; E2E (4 suites) + Visual (2 suites) skipped = 6
      expect(outcome.totals).toEqual({ passed: 20, failed: 0, skipped: 6, total: 26 });
      expect(outcome.resultLine).toContain('20 passed, 0 failed, 6 skipped');
      expect(outcome.resultLine).toContain('2 tiers skipped');
      expect(outcome.resultLine).toContain('Auto-build (`npm run build`) failed');
      expect(outcome.resultLine).not.toMatch(/\b0 skipped\b/);
      // Playwright must NOT have been invoked
      expect(calls.some((c) => c.cmd === 'npx' && c.args[0] === 'playwright')).toBe(false);
      // --teardown still ran
      expect(calls.some((c) => c.cmd === 'harness' && c.args[0] === 'down')).toBe(true);
      // HTML report was written and is honest (does NOT say "All ... passed")
      const html = readFileSync(outcome.reportPath, 'utf8');
      expect(html).not.toContain('No regressions detected since the last run');
      expect(html).toContain('BLOCKED');
      expect(html).toContain('Auto-build');
    });

    it('exits non-zero and reports skipped suites when --no-build is passed and dist is missing', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false, e2eSpecs: 3, visualSpecs: 1 }));
      const { calls, deps } = createOrchestratorDeps(root, { unitPassed: 8 });

      const outcome = await runFullReport(parseArgs(['--no-harness', '--no-build']), deps);

      expect(outcome.exitCode).toBe(1);
      // Integration (2 suites) + E2E (3 suites) + Visual (1 suite) = 6 skipped
      expect(outcome.totals).toEqual({ passed: 8, failed: 0, skipped: 6, total: 14 });
      expect(calls.some((c) => c.cmd === 'npm' && c.args[1] === 'build')).toBe(false);
      expect(outcome.resultLine).toContain('8 passed, 0 failed, 6 skipped');
      expect(outcome.resultLine).toContain('--no-build');
    });

    it('exits 0 with honest skipped count when caller explicitly opts out via --no-e2e', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false, e2eSpecs: 3, visualSpecs: 2 }));
      const { calls, deps } = createOrchestratorDeps(root, { unitPassed: 8 });

      const outcome = await runFullReport(parseArgs(['--no-harness', '--no-e2e']), deps);

      expect(outcome.exitCode).toBe(0);
      expect(calls.some((c) => c.cmd === 'npm' && c.args[1] === 'build')).toBe(false);
      expect(outcome.totals).toEqual({ passed: 8, failed: 0, skipped: 7, total: 15 });
      expect(outcome.resultLine).toContain('8 passed, 0 failed, 7 skipped');
      expect(outcome.resultLine).toContain('Skipped via --no-e2e.');
    });

    it('exits non-zero when auto-build exits 0 but required dist artifacts are still missing', async () => {
      const root = trackTempDir(createTempRepo({ withDist: false, e2eSpecs: 3, visualSpecs: 2 }));
      const { calls, deps } = createOrchestratorDeps(root, { buildBehavior: 'empty-success', unitPassed: 8 });

      const outcome = await runFullReport(parseArgs(['--no-harness']), deps);

      expect(outcome.exitCode).toBe(1);
      expect(calls.some((c) => c.cmd === 'npx' && c.args[0] === 'playwright')).toBe(false);
      expect(outcome.totals).toEqual({ passed: 8, failed: 0, skipped: 7, total: 15 });
      expect(outcome.resultLine).toContain('required outputs are still missing');
    });
  });

  describe('renderReportHtml synopsis honesty', () => {
    const baseReport = {
      startedAt: Date.now(),
      durationMs: 5000,
      git: { branch: 'main', commit: '1234567', dirty: false },
    };

    it('states all checks passed only when every tier ran and nothing was skipped or failed', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', durationMs: 1000, totals: { passed: 10, failed: 0, skipped: 0, total: 10 }, suites: [] },
        { label: 'Integration', status: 'ok', durationMs: 1000, totals: { passed: 5, failed: 0, skipped: 0, total: 5 }, suites: [] },
      ];
      const html = renderReportHtml({ ...baseReport, totals: aggregateTotals(tiers), tiers });
      expect(html).toContain('All 15 regression checks passed across the Unit and Integration tiers.');
    });

    it('never claims all checks passed when required tiers were blocked by a precondition failure', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', durationMs: 1000, totals: { passed: 10, failed: 0, skipped: 0, total: 10 }, suites: [] },
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note: 'Skipped — build failed.',
          preconditionFailed: true,
          suiteCount: 16,
        }),
      ];
      const html = renderReportHtml({ ...baseReport, totals: aggregateTotals(tiers), tiers });
      expect(html).not.toContain('All 26 regression checks passed');
      expect(html).not.toContain('No regressions detected');
      expect(html).toContain('could not run');
      expect(html).toContain('16 suites skipped');
      expect(html).toContain('BLOCKED');
    });

    it('mentions skipped tiers honestly when opted out with --no-e2e', () => {
      const tiers = [
        { label: 'Unit', status: 'ok', durationMs: 1000, totals: { passed: 10, failed: 0, skipped: 0, total: 10 }, suites: [] },
        makePendingTier({
          label: 'E2E (Playwright + Electron)',
          tierKey: 'e2e',
          note: 'Skipped via --no-e2e.',
          preconditionFailed: false,
          suiteCount: 16,
        }),
      ];
      const html = renderReportHtml({ ...baseReport, totals: aggregateTotals(tiers), tiers });
      expect(html).not.toContain('All 26 regression checks passed');
      expect(html).toContain('did not run');
      expect(html).toContain('PENDING');
    });
  });
});
