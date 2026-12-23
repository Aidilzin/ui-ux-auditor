/**
 * Phase 2 Fault-Injection & Degraded-UI state tests:
 *   - Unit: detectRawLeaks, fault manifest loader/normalizer, state-matrix.template.json shape
 *   - Integration (real Chromium):
 *     * fault-bad.html triggers ERR-RAW-LEAK, ERR-STUCK-LOADING, ERR-NO-RECOVERY via probe-matrix.mjs --faults
 *     * fault-bad.html?mode=form triggers ERR-FORM-WIPE via smoke-spec.mjs --run --faults
 *     * fault-clean.html produces ZERO ERR-* false positives under HTTP 500, HTTP 429, and --faults offline
 *     * score-evidence.mjs ingests fault defects with domain 'STATES' and passes validateDiagnosisShape
 *     * NON-LOCAL target skips --faults cleanly without --allow-non-local
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { SCRIPTS, SKILL, readJson, run, serveFixtures, tmpProject, writeJson } from './helpers.mjs';

const imp = (rel) => import(pathToFileURL(path.join(SCRIPTS, rel)).href);
const checks = await imp('lib/page-checks.mjs');
const diagnosis = await imp('lib/diagnosis.mjs');
const mobileRt = await imp('lib/mobile-runtime.mjs');

describe('fault helpers & state-matrix template', () => {
  test('detectRawLeaks catches NaN, undefined, [object Object], stack traces, raw JSON without prose false positives', () => {
    assert.equal(checks.detectRawLeaks('Total: NaN').leaked, true);
    assert.equal(checks.detectRawLeaks('Value is undefined').leaked, true);
    assert.equal(checks.detectRawLeaks('[object Object]').leaked, true);
    assert.equal(checks.detectRawLeaks('TypeError: Cannot read properties of null').leaked, true);
    assert.equal(checks.detectRawLeaks('at render (app.js:12:3)').leaked, true);
    assert.equal(checks.detectRawLeaks('{"error":"boom"}').leaked, true);

    assert.equal(checks.detectRawLeaks('We serve fresh banana bread daily.').leaked, false);
    assert.equal(checks.detectRawLeaks('Unable to load data. Please retry.').leaked, false);
  });

  test('parseFaultFlag / loadFaultManifest / OFFLINE_FAULT_SCENARIO', async () => {
    assert.equal(mobileRt.parseFaultFlag([]).faults, null);
    assert.equal(mobileRt.parseFaultFlag(['--faults', 'offline']).faults, 'offline');
    assert.match(mobileRt.parseFaultFlag(['--faults']).error, /--faults/);
    assert.equal(mobileRt.OFFLINE_FAULT_SCENARIO.network, 'offline');

    const offList = await mobileRt.loadFaultManifest('offline');
    assert.equal(offList.length, 1);
    assert.equal(offList[0].id, 'offline');

    const dir = await tmpProject();
    const manifestPath = path.join(dir, 'faults.json');
    await writeJson(manifestPath, {
      faults: [{ id: 'f500', label: 'HTTP 500', routes: [{ glob: '**/api/**', status: 500, body: '{"error":"x"}' }] }],
    });
    const loaded = await mobileRt.loadFaultManifest(manifestPath, dir);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'f500');
  });

  test('assets/state-matrix.template.json is valid JSON with 6 fault presets and preserves states', async () => {
    const tpl = await readJson(path.join(SKILL, 'assets', 'state-matrix.template.json'));
    assert.ok(tpl.states && typeof tpl.states === 'object');
    assert.ok(Array.isArray(tpl.faults));
    const ids = new Set(tpl.faults.map((f) => f.id));
    for (const expected of ['api-500', 'api-429', 'api-empty', 'api-stale', 'offline', 'slow-3g']) {
      assert.ok(ids.has(expected), `missing fault preset ${expected}`);
    }
  });
});

const { chromium: pwChromium } = createRequire(path.join(SKILL, 'package.json'))('playwright');
const hasChromium = await fs.access(pwChromium.executablePath()).then(() => true, () => false);

describe('fault-injection integration (real Chromium)', { skip: !hasChromium && 'Chromium not installed', timeout: 400000 }, () => {
  let srv;
  before(async () => { srv = await serveFixtures(); });
  after(() => srv.server.close());

  test('fault-bad.html triggers ERR-RAW-LEAK, ERR-STUCK-LOADING, ERR-NO-RECOVERY, ERR-FORM-WIPE and scores into diagnosis.json', async () => {
    const dir = await tmpProject();
    const url = `${srv.base}/fault-bad.html`;
    const manifest = path.join(dir, 'faults.json');
    await writeJson(manifest, {
      faults: [
        {
          id: 'leak-500',
          label: 'Raw leak on 500',
          url: `${srv.base}/fault-bad.html?mode=leak`,
          settleMs: 600,
          routes: [{ glob: '**/api/items', status: 500, contentType: 'application/json', body: '{"error":"db_down"}' }],
        },
        {
          id: 'stuck-500',
          label: 'Stuck loader on 500',
          url: `${srv.base}/fault-bad.html?mode=stuck`,
          settleMs: 600,
          routes: [{ glob: '**/api/items', status: 500, contentType: 'application/json', body: '{"error":"timeout"}' }],
        },
        {
          id: 'norecovery-500',
          label: 'No recovery button on 500',
          url: `${srv.base}/fault-bad.html?mode=norecovery`,
          settleMs: 600,
          routes: [{ glob: '**/api/items', status: 500, contentType: 'application/json', body: '{"error":"fail"}' }],
        },
      ],
    });

    const pre = await run('preflight.mjs', [url, '--skip-deps'], { cwd: dir });
    assert.equal(pre.code, 0, pre.stderr);

    const probe = await run('probe-matrix.mjs', [url, '--faults', manifest], { cwd: dir, timeout: 300000 });
    assert.equal(probe.code, 0, probe.stderr);
    const report = await readJson(path.join(dir, '.audit', 'artifacts', 'latest', 'probe.json'));
    assert.ok(report.faults['leak-500'].defects.some((d) => d.id === 'ERR-RAW-LEAK'), JSON.stringify(report.faults['leak-500']));
    assert.ok(report.faults['stuck-500'].defects.some((d) => d.id === 'ERR-STUCK-LOADING'), JSON.stringify(report.faults['stuck-500']));
    assert.ok(report.faults['norecovery-500'].defects.some((d) => d.id === 'ERR-NO-RECOVERY'), JSON.stringify(report.faults['norecovery-500']));

    // smoke-spec --run --faults for ERR-FORM-WIPE
    const formManifest = path.join(dir, 'form-fault.json');
    await writeJson(formManifest, {
      faults: [{
        id: 'form-500',
        label: 'Form save fails 500',
        url: `${srv.base}/fault-bad.html?mode=form`,
        settleMs: 600,
        routes: [{ glob: '**/api/save', method: 'POST', status: 500, contentType: 'application/json', body: '{"error":"failed"}' }],
        formSubmit: {
          fill: [{ css: '#note', value: 'Important field note' }],
          submit: { css: '#save' },
        },
      }],
    });
    await writeJson(path.join(dir, '.audit', 'stories.json'), {
      stories: [{ id: 'F1', title: 'Form load', steps: [{ goto: '/fault-bad.html?mode=form' }] }],
    });
    const sm = await run('smoke-spec.mjs', ['--run', '--faults', formManifest], { cwd: dir, timeout: 120000 });
    assert.equal(sm.code, 0, sm.stderr);
    const sr = await readJson(path.join(dir, '.audit', 'artifacts', 'latest', 'stories-run.json'));
    const f500 = (sr.faults || []).find((f) => f.id === 'form-500');
    assert.ok(f500?.defects?.some((d) => d.id === 'ERR-FORM-WIPE'), JSON.stringify(sr.faults));

    // score-evidence ingests all 4 ERR-* defects into diagnosis.json under STATES domain
    const sc = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(sc.code, 0, sc.stderr);
    const diag = await readJson(path.join(dir, '.audit', 'diagnosis.json'));
    assert.deepEqual(diagnosis.validateDiagnosisShape(diag), []);
    for (const id of ['ERR-RAW-LEAK', 'ERR-STUCK-LOADING', 'ERR-NO-RECOVERY', 'ERR-FORM-WIPE']) {
      const hit = diag.defects.find((d) => d.id === id);
      assert.ok(hit, `missing ${id} in diagnosis.json`);
      assert.equal(hit.domain, 'STATES', id);
      assert.ok(hit.viewports.some((v) => v.startsWith('fault:')), JSON.stringify(hit));
    }
  });

  test('fault-clean.html: ZERO ERR-* false positives under HTTP 500, HTTP 429, and --faults offline', async () => {
    const dir = await tmpProject();
    const url = `${srv.base}/fault-clean.html`;
    const manifest = path.join(dir, 'clean-faults.json');
    await writeJson(manifest, {
      faults: [
        { id: 'c-500', label: 'HTTP 500', settleMs: 600, routes: [{ glob: '**/api/items', status: 500, contentType: 'application/json', body: '{"error":"err"}' }] },
        { id: 'c-429', label: 'HTTP 429', settleMs: 600, routes: [{ glob: '**/api/items', status: 429, contentType: 'application/json', body: '{"error":"rate"}' }] },
        { id: 'c-offline', label: 'Offline', settleMs: 600, network: 'offline', routes: [] },
      ],
    });
    const pre = await run('preflight.mjs', [url, '--skip-deps'], { cwd: dir });
    assert.equal(pre.code, 0, pre.stderr);

    const probe = await run('probe-matrix.mjs', [url, '--faults', manifest], { cwd: dir, timeout: 300000 });
    assert.equal(probe.code, 0, probe.stderr);
    const report = await readJson(path.join(dir, '.audit', 'artifacts', 'latest', 'probe.json'));
    for (const id of ['c-500', 'c-429', 'c-offline']) {
      const errs = (report.faults[id]?.defects || []).filter((d) => d.id.startsWith('ERR-'));
      assert.deepEqual(errs, [], `${id} unexpected ERR-*: ${JSON.stringify(errs)}`);
    }

    // Standalone --faults offline preset
    const off = await run('probe-matrix.mjs', [url, '--faults', 'offline'], { cwd: dir, timeout: 300000 });
    assert.equal(off.code, 0, off.stderr);
    const offReport = await readJson(path.join(dir, '.audit', 'artifacts', 'latest', 'probe.json'));
    assert.deepEqual((offReport.faults?.offline?.defects || []).filter((d) => d.id.startsWith('ERR-')), []);
  });

  test('NON-LOCAL target skips --faults cleanly without --allow-non-local', async () => {
    const dir = await tmpProject();
    const url = `${srv.base}/fault-clean.html`;
    const env = { UI_AUDIT_FORCE_NON_LOCAL: '1' };
    const pre = await run('preflight.mjs', [url, '--skip-deps'], { cwd: dir, env });
    assert.equal(pre.code, 0, pre.stderr);
    const probe = await run('probe-matrix.mjs', [url, '--faults', 'offline'], { cwd: dir, env, timeout: 300000 });
    assert.equal(probe.code, 0, probe.stderr);
    const report = await readJson(path.join(dir, '.audit', 'artifacts', 'latest', 'probe.json'));
    assert.match(report.toolStatus.faults, /^SKIPPED/);
  });
});
