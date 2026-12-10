import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { FIXTURES, SCRIPTS, exists, minimalDiagnosis, readJson, run, serveFixtures, startSession, tmpProject, writeJson } from './helpers.mjs';

const { scanContent } = await import(pathToFileURL(path.join(SCRIPTS, 'static-slop-scan.mjs')).href);
const ids = (findings) => findings.map((f) => f.id);

// ---------------------------------------------------------------------------
describe('static-slop-scan', () => {
  test('detects raw colors after whitespace/quotes/brackets (`\\b#` bug fixed)', async () => {
    const f = scanContent(await fs.readFile(path.join(FIXTURES, 'slop.tsx'), 'utf-8'), 'slop.tsx');
    const lines = f.filter((x) => x.id === 'SLOP-RAW-COLOR').map((x) => x.line);
    assert.ok(lines.includes(3), 'style={{ color: \'#fff\' }} and bg-[#…] on line 3');
    assert.ok(lines.includes(9), '.btn { color: #fff } on line 9');
    for (const id of ['SLOP-TRANSITION-ALL', 'SLOP-OUTLINE-TRAP', 'SLOP-AI-LEXICON', 'SLOP-MOTION-PHYSICS', 'SLOP-SUPPRESSION']) {
      assert.ok(ids(f).includes(id), `expected ${id}`);
    }
  });

  test('ignores hex in comments, URLs (incl. `//` inside URLs), url(), #private fields and var() fallbacks', async () => {
    const f = scanContent(await fs.readFile(path.join(FIXTURES, 'clean.tsx'), 'utf-8'), 'clean.tsx');
    assert.deepEqual(f.filter((x) => x.id === 'SLOP-RAW-COLOR'), []);
  });

  test('outline-none with focus-visible on a following line is not a trap', async () => {
    const f = scanContent(await fs.readFile(path.join(FIXTURES, 'clean.tsx'), 'utf-8'), 'clean.tsx');
    assert.ok(!ids(f).includes('SLOP-OUTLINE-TRAP'));
  });

  test('URL is stripped before // comments (A5)', () => {
    const f = scanContent("const a = 'https://cdn.example.com//x.css'; const c = '#abc';", 'a.ts');
    assert.deepEqual(ids(f), ['SLOP-RAW-COLOR'], 'the #abc after the URL must still be scanned');
  });

  describe('real-project false positives (flood-monitor run, 2026-12-10)', () => {
    test('CSS custom-property definitions are tokens, not raw colors', () => {
      const css = [':root {', '  --fui-canvas: #e2e8f0;', '  --fui-border: rgba(15, 23, 42, 0.09);', '}', '.x { color: #e2e8f0; }'].join('\n');
      const f = scanContent(css, 'src/web/styles.css').filter((x) => x.id === 'SLOP-RAW-COLOR');
      assert.deepEqual(f.map((x) => x.line), [5]);
      const jsx = `<div style={{ "--seg-active": "#0f172a" }} />`;
      assert.deepEqual(scanContent(jsx, 'a.tsx').filter((x) => x.id === 'SLOP-RAW-COLOR'), []);
    });

    test('outline-none on tabIndex={-1} programmatic focus targets is not a trap', () => {
      const f = scanContent('<h2 tabIndex={-1} className="text-xl outline-none">{name}</h2>', 'a.tsx');
      assert.ok(!ids(f).includes('SLOP-OUTLINE-TRAP'));
      const g = scanContent('<button className="outline-none">Go</button>', 'b.tsx');
      assert.ok(ids(g).includes('SLOP-OUTLINE-TRAP'), 'real controls are still flagged');
    });

    test('100vw inside a max-width cap is fine; sizing to 100vw is not', () => {
      assert.ok(!ids(scanContent('<div className="w-fit max-w-[min(25rem,calc(100vw-4.25rem))]" />', 'a.tsx')).includes('SLOP-VIEWPORT-BUG'));
      assert.ok(!ids(scanContent('.pop { max-width: calc(100vw - 2rem); }', 'a.css')).includes('SLOP-VIEWPORT-BUG'));
      assert.ok(ids(scanContent('.hero { width: 100vw; }', 'a.css')).includes('SLOP-VIEWPORT-BUG'));
    });
  });

  describe('context-scoped SLOP-SUPPRESSION', () => {
    let dir;
    const suppressions = async () => (await readJson(path.join(dir, '.audit/artifacts/latest/static.json'))).findings.filter((f) => f.id === 'SLOP-SUPPRESSION');
    before(async () => {
      dir = await tmpProject();
      await fs.mkdir(path.join(dir, 'src'));
      await fs.writeFile(path.join(dir, 'src', 'legacy.ts'), '// eslint-disable-next-line no-console\nconsole.log(1);\n');
    });

    test('baseline scan (no baseline yet): pre-existing suppressions are P2', async () => {
      await run('static-slop-scan.mjs', ['src', '--json', '.audit/artifacts/latest/static.json'], { cwd: dir });
      const s = await suppressions();
      assert.equal(s.length, 1);
      assert.equal(s[0].severity, 'P2');
    });

    test('later full scan: baseline suppressions stay P2, newly added ones are P0', async () => {
      await fs.mkdir(path.join(dir, '.audit/artifacts/baseline'), { recursive: true });
      await fs.copyFile(path.join(dir, '.audit/artifacts/latest/static.json'), path.join(dir, '.audit/artifacts/baseline/static.json'));
      await fs.appendFile(path.join(dir, 'src', 'legacy.ts'), '// @ts-ignore\nconst x: number = "y";\n');
      const r = await run('static-slop-scan.mjs', ['src', '--json', '.audit/artifacts/latest/static.json'], { cwd: dir });
      assert.equal(r.code, 2);
      const s = await suppressions();
      assert.deepEqual(s.map((f) => [f.line, f.severity]).sort(), [[1, 'P2'], [3, 'P0']]);
    });

    test('--from-hook: a newly added suppression is a blocking P0', async () => {
      await startSession(dir);
      const r = await run('static-slop-scan.mjs', ['--from-hook'], { cwd: dir, input: { tool_input: { file_path: path.join(dir, 'src', 'legacy.ts') } } });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /\[P0\].*SLOP-SUPPRESSION/);
      assert.doesNotMatch(r.stderr, /legacy\.ts:1 /, 'the pre-existing suppression is not re-reported');
    });
  });

  describe('--from-hook', () => {
    let dir;
    before(async () => {
      dir = await tmpProject();
      await fs.mkdir(path.join(dir, 'src'));
      await fs.copyFile(path.join(FIXTURES, 'slop.tsx'), path.join(dir, 'src', 'slop.tsx'));
    });
    const payload = () => ({ tool_input: { file_path: path.join(dir, 'src', 'slop.tsx') } });

    test('inert without an active session (A2)', async () => {
      const r = await run('static-slop-scan.mjs', ['--from-hook'], { cwd: dir, input: payload() });
      assert.equal(r.code, 0);
      assert.equal(r.stdout + r.stderr, '');
    });

    test('--always scans without a session; new P0 → exit 2', async () => {
      const r = await run('static-slop-scan.mjs', ['--from-hook', '--always'], { cwd: dir, input: payload() });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /SLOP-OUTLINE-TRAP|SLOP-SUPPRESSION/);
    });

    test('active session reports only findings not in the baseline', async () => {
      await startSession(dir);
      const r1 = await run('static-slop-scan.mjs', ['--from-hook'], { cwd: dir, input: payload() });
      assert.equal(r1.code, 2);
      // Baseline = current findings → nothing new.
      const scan = await run('static-slop-scan.mjs', ['src', '--json', '.audit/artifacts/baseline/static.json'], { cwd: dir });
      assert.equal(scan.code, 2);
      const r2 = await run('static-slop-scan.mjs', ['--from-hook'], { cwd: dir, input: payload() });
      assert.equal(r2.code, 0);
      assert.equal(r2.stdout, '');
      // Introduce a new P1 → non-blocking additionalContext.
      await fs.appendFile(path.join(dir, 'src', 'slop.tsx'), "\nconst fresh = { color: '#123456' };\n");
      const r3 = await run('static-slop-scan.mjs', ['--from-hook'], { cwd: dir, input: payload() });
      assert.equal(r3.code, 0);
      assert.match(r3.json.hookSpecificOutput.additionalContext, /SLOP-RAW-COLOR/);
    });
  });
});

// ---------------------------------------------------------------------------
describe('gate-check', () => {
  let dir;
  before(async () => { dir = await tmpProject(); });
  const edit = (p) => ({ tool_input: { file_path: p } });
  const bash = (command) => ({ tool_input: { command } });

  test('inert without a session', async () => {
    const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit('src/App.tsx') });
    assert.equal(r.code, 0);
  });

  test('inert when the session expired (>12h) (A3)', async () => {
    await startSession(dir, { hoursAgo: 13 });
    const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit('src/App.tsx') });
    assert.equal(r.code, 0);
  });

  describe('active session, no diagnosis', () => {
    before(async () => { await startSession(dir); });

    test('v0.1.2: heredoc bodies and quoted strings are not redirects (field-test false alarm)', async () => {
      // The exact shape that was blocked on flood-monitor: JSON with ">" inside a heredoc written to .audit/artifacts.
      const heredoc = `cat > .audit/artifacts/latest/critic-evidence.json <<'EOF'\n{"detail":"Tab goes input > All..States > 'Near me'; Layers>Radar"}\nEOF\nnode s.mjs > /dev/null`;
      const r = await run('gate-check.mjs', ['--mode', 'pre-bash'], { cwd: dir, input: bash(heredoc) });
      assert.equal(r.code, 0, r.stderr);
      const quoted = await run('gate-check.mjs', ['--mode', 'pre-bash'], { cwd: dir, input: bash('echo "a > src/x.ts" > .audit/artifacts/note.txt') });
      assert.equal(quoted.code, 0, quoted.stderr);
      const ps = await run('gate-check.mjs', ['--mode', 'pre-bash'], { cwd: dir, input: bash("$s = @'\nfoo > src/bad.ts\n'@\nWrite-Output $s") });
      assert.equal(ps.code, 0, ps.stderr);
    });

    test('v0.1.2: real redirects are still caught, including quoted and heredoc-fed targets', async () => {
      for (const cmd of ['cat > "src/x.ts"', 'cat <<EOF > src/w.ts\nbody\nEOF', 'echo "a > b" >> src/y.ts', 'Set-Content -Path "src/z.ts" -Value "a > b"']) {
        const r = await run('gate-check.mjs', ['--mode', 'pre-bash'], { cwd: dir, input: bash(cmd) });
        assert.equal(r.code, 2, `should block: ${cmd}`);
      }
    });

    test('source edit blocked with escape hatch text (A3/A7)', async () => {
      const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit('src/App.tsx') });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /UI-AUDIT-GATE BLOCKED/);
      assert.match(r.stderr, /preflight\.mjs" --end --force/);
    });

    test('absolute Windows-style path into .audit/artifacts is allowed (deadlock fix)', async () => {
      const abs = path.join(dir, '.audit', 'artifacts', 'latest', 'critic-evidence.json');
      const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit(abs) });
      assert.equal(r.code, 0);
    });

    test('DESIGN.md and paths outside the project are allowed', async () => {
      assert.equal((await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit(path.join(dir, 'DESIGN.md')) })).code, 0);
      assert.equal((await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit(path.join(dir, '..', 'elsewhere.txt')) })).code, 0);
    });

    test('critic-evidence.json and state-matrix.json stay writable (Edit/Write and shell) while diagnosis.json is locked', async () => {
      for (const p of ['.audit/artifacts/latest/critic-evidence.json', '.audit/state-matrix.json', path.join(dir, '.audit', 'state-matrix.json')]) {
        const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit(p) });
        assert.equal(r.code, 0, `${p}: ${r.stderr}`);
      }
      for (const cmd of ["echo '{\"items\":[]}' > .audit/artifacts/latest/critic-evidence.json", "Set-Content -Path .audit/state-matrix.json -Value '{}'"]) {
        const r = await run('gate-check.mjs', ['--mode', 'pre-bash'], { cwd: dir, input: bash(cmd) });
        assert.equal(r.code, 0, `${cmd}: ${r.stderr}`);
      }
      // Writing them never counts as a source edit (the Stop gate stays quiet after Phase 1).
      assert.equal((await readJson(path.join(dir, '.audit', 'session.json'))).sourceEdits, 0);
    });

    test('hand-editing session.json is blocked', async () => {
      const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit('.audit/session.json') });
      assert.equal(r.code, 2);
    });

    test('hand-editing diagnosis.json is blocked', async () => {
      const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit('.audit/diagnosis.json') });
      assert.equal(r.code, 2);
    });

    const cases = [
      ['sed -i s/a/b/ src/App.tsx', 2],
      ["Set-Content -Path src/x.css -Value 'a'", 2],
      ['echo hi | tee src/x.txt', 2],
      ['cat a.txt > src/out.ts', 2],
      ['cp tmp.css src/styles/main.css', 2],
      ['echo {} > .audit/diagnosis.json', 2],
      ['npm test 2>&1', 0],
      ['ls src > /dev/null 2>/dev/null', 0],
      ['Get-ChildItem src >$null', 0],
      ['node scripts/x.mjs > .audit/artifacts/latest/out.json', 0],
      ['git status', 0],
    ];
    for (const [cmd, code] of cases) {
      test(`pre-bash: ${cmd} → ${code}`, async () => {
        const r = await run('gate-check.mjs', ['--mode', 'pre-bash'], { cwd: dir, input: bash(cmd) });
        assert.equal(r.code, code, r.stderr);
      });
    }
  });

  describe('with a valid diagnosis', () => {
    before(async () => {
      await startSession(dir);
      await writeJson(path.join(dir, '.audit', 'diagnosis.json'), minimalDiagnosis([
        { id: 'LAY-OVERFLOW', severity: 'P0', location: 'document', status: 'OPEN', source: 'probe' },
      ]));
    });

    test('closure does not block before any source edit, even with pre-existing dirty files (session flag, not git status)', async () => {
      // A dirty, uncommitted source file that existed before the audit must not count as "edits started".
      await fs.mkdir(path.join(dir, 'src'), { recursive: true });
      await fs.writeFile(path.join(dir, 'src', 'dirty.tsx'), "export const x = { color: '#fff' };\n");
      const r = await run('gate-check.mjs', ['--mode', 'closure'], { cwd: dir, input: {} });
      assert.equal(r.code, 0, r.stderr);
    });

    test('source edit allowed and counted', async () => {
      const r = await run('gate-check.mjs', ['--mode', 'pre-edit'], { cwd: dir, input: edit('src/App.tsx') });
      assert.equal(r.code, 0);
      assert.equal((await readJson(path.join(dir, '.audit', 'session.json'))).sourceEdits, 1);
    });

    test('closure blocks open P0 once edits started; honors stop_hook_active', async () => {
      const r = await run('gate-check.mjs', ['--mode', 'closure'], { cwd: dir, input: {} });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /LAY-OVERFLOW/);
      const r2 = await run('gate-check.mjs', ['--mode', 'closure'], { cwd: dir, input: { stop_hook_active: true } });
      assert.equal(r2.code, 0);
    });
  });
});

// ---------------------------------------------------------------------------
function probeFixture() {
  const vp = (name) => ({
    defects: [
      { id: 'LAY-ALIGN', severity: 'P2', selector: 'flex/grid', count: 2, detail: `drift on ${name}` },
      { id: 'IA-02', severity: 'P1', selector: 'h1:count', detail: 'Expected exactly 1 visible <h1>, found 2' },
    ],
    axeViolations: [{ id: 'color-contrast', impact: 'serious', nodes: name === 'desktop' ? 3 : 2 }],
    contrast: { wcagFail: name === 'mobile' ? 4 : 1, apcaFail: 2, samples: [] },
    focusObscured: [],
    pageErrors: [],
  });
  return { url: 'http://x', viewports: { desktop: vp('desktop'), tablet: vp('tablet'), mobile: vp('mobile'), reflow320: vp('reflow320') }, states: {} };
}

describe('score-evidence', () => {
  let dir;
  const latest = (f) => path.join(dir, '.audit', 'artifacts', 'latest', f);
  const diagPath = () => path.join(dir, '.audit', 'diagnosis.json');
  before(async () => {
    dir = await tmpProject();
    await startSession(dir);
    // Critic citations are bounds-checked (v0.1.2): the cited file/line must exist.
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'Form.tsx'), Array.from({ length: 60 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n');
  });

  test('fails closed without probe.json', async () => {
    const r = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(r.code, 1);
    assert.equal(await exists(diagPath()), false);
  });

  test('dedupes across 4 viewports and snapshots the baseline on first run', async () => {
    await writeJson(latest('probe.json'), probeFixture());
    await fs.writeFile(latest('desktop.png'), 'png-bytes');
    await writeJson(latest('critic-evidence.json'), { items: [{ id: 'MC-01', domain: 'MC', weight: -3, location: 'src/Form.tsx:42', detail: 'Generic "Submit" CTA' }] });
    const r = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.baselineCreated, true);
    const d = await readJson(diagPath());
    for (const id of ['LAY-ALIGN', 'IA-02', 'AXE-color-contrast', 'CONTRAST-DUAL']) {
      const m = d.defects.filter((x) => x.id === id);
      assert.equal(m.length, 1, `${id} deduped`);
      assert.deepEqual(m[0].viewports.sort(), ['desktop', 'mobile', 'reflow320', 'tablet']);
    }
    assert.equal(d.defects.find((x) => x.id === 'CONTRAST-DUAL').severity, 'P0');
    assert.equal(d.defects.find((x) => x.id === 'AXE-color-contrast').count, 3);
    assert.ok(await exists(path.join(dir, '.audit', 'artifacts', 'baseline', 'desktop.png')));
    assert.ok(await exists(path.join(dir, '.audit', 'artifacts', 'baseline', 'probe.json')));
  });

  test('A1: re-detected probe defect never carries VERIFIED; DEFERRED (with rationale) and critic VERIFIED do', async () => {
    const d = await readJson(diagPath());
    d.defects.find((x) => x.id === 'IA-02').status = 'VERIFIED'; // tampered
    Object.assign(d.defects.find((x) => x.id === 'LAY-ALIGN'), { status: 'DEFERRED', rationale: 'TICKET-12' });
    d.defects.find((x) => x.id === 'MC-01').status = 'VERIFIED';
    await writeJson(diagPath(), d);

    const r = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.baselineCreated, false);
    const d2 = await readJson(diagPath());
    assert.equal(d2.defects.find((x) => x.id === 'IA-02').status, 'OPEN');
    assert.equal(d2.defects.find((x) => x.id === 'LAY-ALIGN').status, 'DEFERRED');
    assert.equal(d2.defects.find((x) => x.id === 'LAY-ALIGN').rationale, 'TICKET-12');
    assert.equal(d2.defects.find((x) => x.id === 'MC-01').status, 'VERIFIED');
    assert.equal(d2.baselineScore, d.baselineScore);
  });

  test('v0.1.2 score math: VERIFIED/DEFERRED stop penalizing and are counted', async () => {
    const d = await readJson(diagPath());
    assert.equal(typeof d.defects[0].weight, 'number', 'defects keep their weight for re-scoring');
    const open = await run('score-evidence.mjs', [], { cwd: dir });
    const before = open.json.score100;
    const all = await readJson(diagPath());
    const vf = path.join(dir, 'v-score.json');
    await writeJson(vf, { verdicts: all.defects.filter((x) => x.source !== 'critic').map((x) => ({ id: x.id, location: x.location, status: 'DEFERRED', rationale: 'test waiver' }))
      .concat(all.defects.filter((x) => x.source === 'critic').map((x) => ({ id: x.id, location: x.location, status: 'VERIFIED', evidence: 'fixed' }))) });
    const r = await run('set-status.mjs', ['--verdicts', vf], { cwd: dir });
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.json.score100 > before, `set-status re-scores immediately (${before} -> ${r.json.score100})`);
    assert.equal(r.json.counts.openP0, 0);
    assert.equal(r.json.counts.verified + r.json.counts.deferred, all.defects.length);
    // Carried forward on the next score-evidence run: same score, not back to the penalized one.
    const again = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(again.json.score100, r.json.score100);
    assert.ok(again.json.counts.deferred > 0 && again.json.counts.verified > 0);
    // Restore OPEN for the remaining tests.
    const reset = await readJson(diagPath());
    for (const x of reset.defects) { x.status = 'OPEN'; delete x.rationale; }
    await writeJson(diagPath(), reset);
  });

  test('v0.1.2 citation bounds: hallucinated file:line critic items are rejected, not scored', async () => {
    await writeJson(latest('critic-evidence.json'), { items: [
      { id: 'MC-01', domain: 'MC', weight: -3, location: 'src/Form.tsx:42', detail: 'real' },
      { id: 'VH-01', domain: 'VH', weight: -3, location: 'src/Form.tsx:121', detail: 'line past EOF' },
      { id: 'IA-05', domain: 'IA', weight: -3, location: 'src/Missing.tsx:3', detail: 'no such file' },
      { id: 'SNR-04', domain: 'SNR', weight: -2, location: '.dock .sev-grid', detail: 'selector citation' },
    ] });
    const r = await run('score-evidence.mjs', [], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    const d = await readJson(diagPath());
    const ids = d.defects.filter((x) => x.source === 'critic').map((x) => x.id).sort();
    assert.deepEqual(ids, ['MC-01', 'SNR-04']);
    assert.deepEqual(d.rejectedCitations.map((x) => x.id).sort(), ['IA-05', 'VH-01']);
    assert.match(d.rejectedCitations.find((x) => x.id === 'VH-01').reason, /outside src\/Form\.tsx \(1-60\)/);
    assert.ok(r.json.rejectedCitations.length === 2, 'surfaced on stdout too');
    await writeJson(latest('critic-evidence.json'), { items: [{ id: 'MC-01', domain: 'MC', weight: -3, location: 'src/Form.tsx:42', detail: 'Generic "Submit" CTA' }] });
  });

  test('static findings roll up to one defect per (rule, file) with every line listed', async () => {
    const findings = [3, 9, 14].map((line) => ({ id: 'SLOP-RAW-COLOR', severity: 'P1', weight: -2, file: 'src/a.css', line, location: `src/a.css:${line}`, detail: 'raw color' }));
    findings.push({ id: 'SLOP-RAW-COLOR', severity: 'P1', weight: -2, file: 'src/b.tsx', line: 1, location: 'src/b.tsx:1', detail: 'raw color' });
    await writeJson(latest('static.json'), { findings });
    await run('score-evidence.mjs', [], { cwd: dir });
    const d = await readJson(diagPath());
    const raw = d.defects.filter((x) => x.id === 'SLOP-RAW-COLOR');
    assert.equal(raw.length, 2);
    const a = raw.find((x) => x.location === 'src/a.css');
    assert.deepEqual(a.lines, [3, 9, 14]);
    assert.equal(a.count, 3);
    await fs.rm(latest('static.json'));
  });

  test('resolved probe defects disappear on re-probe', async () => {
    const p = probeFixture();
    for (const v of Object.values(p.viewports)) v.defects = v.defects.filter((x) => x.id !== 'IA-02');
    await writeJson(latest('probe.json'), p);
    await run('score-evidence.mjs', [], { cwd: dir });
    const d = await readJson(diagPath());
    assert.equal(d.defects.some((x) => x.id === 'IA-02'), false);
    assert.ok(d.scoreDelta > 0);
  });
});

// ---------------------------------------------------------------------------
describe('probe-matrix pixel helpers', async () => {
  const { decodePng, dominantBackground, emptyShape } = await import(pathToFileURL(path.join(SCRIPTS, 'probe-matrix.mjs')).href);
  const zlib = await import('node:zlib');

  /** Build an RGB PNG using a mix of filter types so the unfilter paths are exercised. */
  function makePng(width, height, pixelAt) {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
    const stride = width * 3;
    const rows = [];
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y++) {
      const cur = Buffer.alloc(stride);
      for (let x = 0; x < width; x++) cur.set(pixelAt(x, y), x * 3);
      const f = y % 3 === 0 ? 0 : y % 3 === 1 ? 1 : 2; // None, Sub, Up
      const out = Buffer.alloc(stride);
      for (let i = 0; i < stride; i++) out[i] = (cur[i] - (f === 1 ? (i >= 3 ? cur[i - 3] : 0) : f === 2 ? prev[i] : 0)) & 0xff;
      rows.push(Buffer.from([f]), out);
      prev = cur;
    }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
  }

  test('emptyShape empties arrays at any depth and keeps object shapes', () => {
    assert.deepEqual(emptyShape([{ a: 1 }]), []);
    assert.deepEqual(emptyShape({ type: 'FeatureCollection', features: [{ id: 1 }] }), { type: 'FeatureCollection', features: [] });
    assert.deepEqual(emptyShape({ items: [1, 2], meta: { total: 2, tags: ['x'], next: null } }), { items: [], meta: { total: 2, tags: [], next: null } });
    assert.equal(emptyShape('ok'), 'ok');
  });

  test('decodes filtered PNG rows and finds the background behind white text (sibling-layer case)', () => {
    // 40x16 dark "thumb" with a few white glyph pixels.
    const png = makePng(40, 16, (x, y) => ((x * 7 + y) % 11 === 0 ? [255, 255, 255] : [15, 23, 42]));
    const img = decodePng(png);
    assert.equal(img.width, 40);
    assert.deepEqual([...img.px.subarray(0, 3)], [255, 255, 255]);
    assert.deepEqual([...img.px.subarray(3, 6)], [15, 23, 42]);
    const bg = dominantBackground(img, { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual([bg.r, bg.g, bg.b], [15, 23, 42]);
  });
});

// ---------------------------------------------------------------------------
describe('set-status', () => {
  let dir;
  before(async () => {
    dir = await tmpProject();
    await startSession(dir, { sourceEdits: 1 });
    await writeJson(path.join(dir, '.audit', 'diagnosis.json'), minimalDiagnosis([
      { id: 'LAY-OVERFLOW', severity: 'P0', location: 'document', status: 'OPEN', source: 'probe' },
      { id: 'MC-01', severity: 'P1', location: 'src/Form.tsx:42', status: 'OPEN', source: 'critic' },
    ]));
    await writeJson(path.join(dir, '.audit', 'state-matrix.json'), { states: { empty: { required: true, status: 'OPEN' }, disabled: { required: false, status: 'OPEN' } } });
  });

  test('refuses VERIFIED for probe findings', async () => {
    const r = await run('set-status.mjs', ['--id', 'LAY-OVERFLOW', '--status', 'VERIFIED'], { cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.json.errors[0], /cannot be marked VERIFIED/);
  });

  test('DEFERRED requires a rationale', async () => {
    const r = await run('set-status.mjs', ['--id', 'LAY-OVERFLOW', '--status', 'DEFERRED'], { cwd: dir });
    assert.equal(r.code, 1);
  });

  test('v0.1.2: state cells accept FAIL and OPEN (verifier contract); FAIL keeps closure shut', async () => {
    const r = await run('set-status.mjs', ['--state', 'empty', '--status', 'FAIL'], { cwd: dir });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.errors, []);
    assert.equal((await readJson(path.join(dir, '.audit', 'state-matrix.json'))).states.empty.status, 'FAIL');
    const gate = await run('gate-check.mjs', ['--mode', 'closure'], { cwd: dir, input: {} });
    assert.equal(gate.code, 2);
    assert.match(gate.stderr, /empty/);
    const r2 = await run('set-status.mjs', ['--state', 'empty', '--status', 'OPEN'], { cwd: dir });
    assert.equal(r2.code, 0);
  });

  test('verdict file closes critic + state items; closure then passes', async () => {
    const before = await run('gate-check.mjs', ['--mode', 'closure'], { cwd: dir, input: {} });
    assert.equal(before.code, 2);
    const vf = path.join(dir, 'verdicts.json');
    await writeJson(vf, {
      verdicts: [
        { id: 'MC-01', status: 'VERIFIED', evidence: 'Button reads "Save API key"' },
        { id: 'LAY-OVERFLOW', status: 'DEFERRED', rationale: 'Third-party embed, TICKET-9' },
      ],
      states: [{ state: 'empty', status: 'VERIFIED', evidence: 'First-use empty state with Create CTA' }],
    });
    const r = await run('set-status.mjs', ['--verdicts', vf], { cwd: dir });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.applied, 3);
    const after = await run('gate-check.mjs', ['--mode', 'closure'], { cwd: dir, input: {} });
    assert.equal(after.code, 0, after.stderr);
  });
});

// ---------------------------------------------------------------------------
describe('preflight session lifecycle', () => {
  let srv;
  before(async () => { srv = await serveFixtures(); });
  after(() => srv.server.close());

  test('starts a session, seeds the state matrix, resumes on second run', async () => {
    const dir = await tmpProject();
    const r = await run('preflight.mjs', [`${srv.base}/good-page.html`, '--skip-deps'], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    const s = await readJson(path.join(dir, '.audit', 'session.json'));
    assert.ok(Date.parse(s.startedAt));
    assert.ok(await exists(path.join(dir, '.audit', 'state-matrix.json')));
    const r2 = await run('preflight.mjs', [`${srv.base}/good-page.html`, '--skip-deps'], { cwd: dir });
    assert.match(r2.stdout, /Resuming active session/);
  });

  test('A8: new session archives stale diagnosis, state matrix and baseline', async () => {
    const dir = await tmpProject();
    await startSession(dir, { hoursAgo: 20 });
    await writeJson(path.join(dir, '.audit', 'diagnosis.json'), minimalDiagnosis());
    await writeJson(path.join(dir, '.audit', 'artifacts', 'baseline', 'probe.json'), {});
    const r = await run('preflight.mjs', [`${srv.base}/good-page.html`, '--skip-deps'], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Archived stale/);
    assert.equal(await exists(path.join(dir, '.audit', 'diagnosis.json')), false);
    assert.equal(await exists(path.join(dir, '.audit', 'artifacts', 'baseline')), false);
    const [stamp] = await fs.readdir(path.join(dir, '.audit', 'archive'));
    const archived = await fs.readdir(path.join(dir, '.audit', 'archive', stamp));
    assert.ok(archived.includes('diagnosis.json') && archived.includes('baseline'));
  });

  test('unreachable URL fails', async () => {
    const dir = await tmpProject();
    const r = await run('preflight.mjs', ['http://127.0.0.1:9/', '--skip-deps'], { cwd: dir });
    assert.equal(r.code, 1);
  });

  test('A7: --end refuses with open P0, --end --force ends, clean --end ends', async () => {
    const dir = await tmpProject();
    await startSession(dir);
    await writeJson(path.join(dir, '.audit', 'diagnosis.json'), minimalDiagnosis([
      { id: 'LAY-OVERFLOW', severity: 'P0', location: 'document', status: 'OPEN', source: 'probe' },
    ]));
    const r = await run('preflight.mjs', ['--end'], { cwd: dir });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /REFUSED/);
    assert.ok(await exists(path.join(dir, '.audit', 'session.json')));

    const f = await run('preflight.mjs', ['--end', '--force'], { cwd: dir });
    assert.equal(f.code, 0);
    assert.equal(await exists(path.join(dir, '.audit', 'session.json')), false);

    await startSession(dir);
    await writeJson(path.join(dir, '.audit', 'diagnosis.json'), minimalDiagnosis([]));
    const c = await run('preflight.mjs', ['--end'], { cwd: dir });
    assert.equal(c.code, 0, c.stderr);
  });
});

// ---------------------------------------------------------------------------
describe('lib/target (Batch 1 safety)', async () => {
  const { classifyTarget, redactUrl, redactText, redactDeep } = await import(pathToFileURL(path.join(SCRIPTS, 'lib', 'target.mjs')).href);

  test('LOCAL only for loopback, *.localhost, *.test and file:', () => {
    for (const u of ['http://localhost:5173/', 'http://127.0.0.1:8080/x', 'http://127.4.5.6', 'http://[::1]:3000', 'http://[::ffff:127.0.0.1]/',
      'http://app.localhost', 'https://shop.test/cart', 'file:///C:/site/index.html']) assert.equal(classifyTarget(u).kind, 'LOCAL', u);
    for (const u of ['https://example.com', 'https://staging.example.com', 'https://preview-123.vercel.app', 'http://192.168.1.4:5173',
      'http://10.0.0.2', 'http://[::ffff:10.0.0.1]/', 'http://localhost.evil.com', 'http://mytest.com', 'not a url']) assert.equal(classifyTarget(u).kind, 'NON-LOCAL', u);
  });

  test('UI_AUDIT_FORCE_NON_LOCAL only makes classification stricter, and never echoes the query', () => {
    process.env.UI_AUDIT_FORCE_NON_LOCAL = '1';
    try {
      const c = classifyTarget('http://localhost:5173/?token=abc');
      assert.equal(c.kind, 'NON-LOCAL');
      assert.equal(c.host, 'localhost');
    } finally { delete process.env.UI_AUDIT_FORCE_NON_LOCAL; }
  });

  test('redactUrl scrubs sensitive params, fragments and userinfo; keeps the rest', () => {
    assert.equal(redactUrl('https://x.com/a?token=abc&page=2'), 'https://x.com/a?token=REDACTED&page=2');
    assert.equal(redactUrl('https://u:p@x.com/cb#access_token=zz&state=1'), 'https://REDACTED:REDACTED@x.com/cb#access_token=REDACTED&state=1');
    assert.equal(redactUrl('https://x.com/?design=1&sig=abc&X-Amz-Signature=def'), 'https://x.com/?design=1&sig=REDACTED&X-Amz-Signature=REDACTED');
    assert.equal(redactUrl('not a url'), 'not a url');
  });

  test('redactText scrubs absolute + relative URLs, JWTs and bearer tokens inside free text', () => {
    assert.equal(redactText('GET https://api.x.com/v1?api_key=sk_live_1&q=hi failed.'), 'GET https://api.x.com/v1?api_key=REDACTED&q=hi failed.');
    assert.equal(redactText('fetch /api/data?session_id=s1&page=2 401'), 'fetch /api/data?session_id=REDACTED&page=2 401');
    assert.equal(redactText('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer [REDACTED]');
    assert.match(redactText('jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4fw'), /\[REDACTED_JWT\]/);
    assert.equal(redactText('a.keyboard > .monkey ?page=2'), 'a.keyboard > .monkey ?page=2');
  });

  test('redactDeep walks objects and arrays', () => {
    const out = redactDeep({ url: 'http://h/?password=x', list: ['ok', { m: 'see ?auth=1' }], n: 3 });
    assert.deepEqual(out, { url: 'http://h/?password=REDACTED', list: ['ok', { m: 'see ?auth=REDACTED' }], n: 3 });
  });

  test('preflight records the target class and warns on NON-LOCAL without echoing secrets', async () => {
    const srv = await serveFixtures();
    try {
      const dir = await tmpProject();
      const url = `${srv.base}/good-page.html?token=secret123`;
      const r = await run('preflight.mjs', [url, '--skip-deps'], { cwd: dir, env: { UI_AUDIT_FORCE_NON_LOCAL: '1' } });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /Target: NON-LOCAL/);
      assert.match(r.stdout, /read-only audit/);
      assert.doesNotMatch(r.stdout + r.stderr, /secret123/);
      const s = await readJson(path.join(dir, '.audit', 'session.json'));
      assert.equal(s.target, 'NON-LOCAL');
      assert.equal(s.allowNonLocal, false);
      const r2 = await run('preflight.mjs', [url, '--skip-deps', '--allow-non-local'], { cwd: dir, env: { UI_AUDIT_FORCE_NON_LOCAL: '1' } });
      assert.match(r2.stdout, /--allow-non-local: mocked API states and DOM stress run/);
      assert.equal((await readJson(path.join(dir, '.audit', 'session.json'))).allowNonLocal, true);
      const local = await run('preflight.mjs', [`${srv.base}/good-page.html`, '--skip-deps'], { cwd: await tmpProject() });
      assert.match(local.stdout, /Target: LOCAL/);
      assert.doesNotMatch(local.stdout, /WARN: NON-LOCAL/);
    } finally { srv.server.close(); }
  });
});
