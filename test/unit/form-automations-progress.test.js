/* eslint-env mocha */
import assert from 'assert';
import { splitLines } from '../../tools/form-automations/api.js';
import { easedProgress, formatElapsed, runFraction } from '../../tools/form-automations/views/progress.js';

describe('Form Automations: progress panel', () => {
  it('eases toward completion over the expected time, and never fills before the answer', () => {
    assert.strictEqual(easedProgress(0, 30000), 0);
    const atExpected = easedProgress(30000, 30000);
    assert.ok(atExpected > 0.75 && atExpected < 0.85, `about 80% at the expected time (${atExpected})`);
    assert.ok(easedProgress(10000, 30000) < atExpected, 'grows over time');
    assert.ok(easedProgress(10 * 60000, 30000) <= 0.95, 'stays below full when it takes much longer');
    assert.strictEqual(easedProgress(1000, 0), 0);
  });

  it('measures a test run by the steps that finished, skipped ones included', () => {
    const overlay = {
      states: {
        a: { state: 'done' }, b: { state: 'skipped' }, c: { state: 'running' }, d: { state: 'pending' },
      },
    };
    assert.strictEqual(runFraction(overlay), 0.5);
    assert.strictEqual(runFraction({ states: {} }), 0);
  });

  it('shows the elapsed time as m:ss', () => {
    assert.strictEqual(formatElapsed(7400), '0:07');
    assert.strictEqual(formatElapsed(75000), '1:15');
  });

  it('reads the gateway\'s NDJSON progress as complete lines, keeping a partial one for later', () => {
    const { events, rest } = splitLines('{"phase":{"id":"form"}}\n{"phase":{"id":"llm"}}\n{"res');
    assert.deepStrictEqual(events, [{ phase: { id: 'form' } }, { phase: { id: 'llm' } }]);
    assert.strictEqual(rest, '{"res');
    assert.deepStrictEqual(splitLines(`${rest}ult":{"ok":true}}\n`).events, [{ result: { ok: true } }]);
  });
});
