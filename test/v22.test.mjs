/**
 * v2.2.0 unit tests: CX-EMOJI-OVERUSE, TYP-WALL-OF-TEXT, IA-TOGGLE-CLOSE validation and scoring.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { SCRIPTS } from './helpers.mjs';

const imp = (rel) => import(pathToFileURL(path.join(SCRIPTS, rel)).href);
const checks = await imp('lib/page-checks.mjs');
const smoke = await imp('smoke-spec.mjs');
const score = await imp('score-evidence.mjs');

describe('v2.2.0 pure helpers (page-checks)', () => {
  test('extractEmojis catches system emojis and ignores legal symbols and plain text', () => {
    assert.deepEqual(checks.extractEmojis('⚠️ Wind 💨 50 km/h 🌊'), ['⚠', '💨', '🌊']);
    assert.deepEqual(checks.extractEmojis('© OpenStreetMap · 50 km/h · Alert'), []);
    assert.deepEqual(checks.extractEmojis('📍 Selangor'), ['📍']);
  });

  test('analyzeTextWall detects unstructured >100w blocks and ALL-CAPS walls, ignores structured content', () => {
    const wall = Array.from({ length: 115 }, (_, i) => `word${i}`).join(' ');
    assert.equal(checks.analyzeTextWall({ text: wall, lineCount: 8, hasStructure: false }).wall, true);
    assert.equal(checks.analyzeTextWall({ text: wall, lineCount: 8, hasStructure: true }).wall, false);

    const caps = 'SECTION A FOR MALAYSIAN WATERS THUNDERSTORMS HEAVY RAIN AND STRONG WINDS ARE EXPECTED OVER ALL COASTAL AREAS';
    const capsRes = checks.analyzeTextWall({ text: caps, lineCount: 3, hasStructure: false });
    assert.equal(capsRes.wall, true);
    assert.match(capsRes.reason, /ALL-CAPS/);

    const short = 'Thunderstorms expected over Selangor until 5:00 PM.';
    assert.equal(checks.analyzeTextWall({ text: short, lineCount: 2, hasStructure: false }).wall, false);
  });

  test('v2.2.0 helpers serialize cleanly into bare vm context', () => {
    const helpers = vm.runInNewContext(`(${checks.helpersSource()})`, {});
    assert.equal(helpers.extractEmojis('⚠️ Alerts').length, 1);
    assert.equal(helpers.analyzeTextWall({ text: 'SECTION A FOR MALAYSIAN WATERS THUNDERSTORMS HEAVY RAIN AND STRONG WINDS EXPECTED OVER COASTAL AREAS', lineCount: 4, hasStructure: false }).wall, true);
    assert.equal(helpers.checkMarkerBadge({ contrastRatio: 3.1, overflowPx: 6, isTeardrop: true, hasBottomAnchor: false }).issues.length, 3);
    assert.equal(helpers.checkMarkerBadge({ contrastRatio: 7.2, overflowPx: 0, isTeardrop: true, hasBottomAnchor: true }).ok, true);
    assert.ok(checks.REST_CHECKS.includes('CX-EMOJI-OVERUSE'));
    assert.ok(checks.REST_CHECKS.includes('TYP-WALL-OF-TEXT'));
    assert.ok(checks.REST_CHECKS.includes('MAP-MARKER-QUALITY'));
    assert.ok(checks.CHECKPOINT_CHECKS.includes('CX-EMOJI-OVERUSE'));
    assert.ok(checks.CHECKPOINT_CHECKS.includes('TYP-WALL-OF-TEXT'));
    assert.ok(checks.CHECKPOINT_CHECKS.includes('MAP-MARKER-QUALITY'));
  });
});

describe('v2.2.0 smoke-spec & score-evidence', () => {
  test('validateStories accepts toggleClose boolean and dismiss:"trigger", rejects non-boolean toggleClose', () => {
    const ok = smoke.validateStories({
      stories: [{
        id: 'S1', title: 'Toggle close', steps: [
          { open: { role: 'button', name: 'Forecast' }, toggleClose: true },
          { dismiss: 'trigger' },
        ],
      }],
    }, null);
    assert.equal(ok.errors.length, 0, JSON.stringify(ok.errors));

    const bad = smoke.validateStories({
      stories: [{
        id: 'S1', title: 'Bad toggleClose', steps: [
          { open: { role: 'button', name: 'Forecast' }, toggleClose: 'yes' },
        ],
      }],
    }, null);
    assert.match(bad.errors[0], /"toggleClose" must be true or false/);
  });

  test('CX_SEVERITY includes CX-EMOJI-OVERUSE at P2 for all audiences', () => {
    assert.deepEqual(score.CX_SEVERITY['CX-EMOJI-OVERUSE'], {
      'general-public': 'P2',
      prosumer: 'P2',
      'technical-specialist': 'P2',
    });
  });
});
