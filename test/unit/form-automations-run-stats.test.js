/* eslint-env mocha */
import assert from 'assert';
import { describeRuns } from '../../tools/form-automations/views/run-stats.js';

describe('Form Automations: an automation\'s runs in the list', () => {
  it('should count a rejection as an outcome of a run that succeeded, not as a failure', () => {
    assert.deepStrictEqual(describeRuns({
      total: 2,
      done: 1,
      rejected: 1,
      waiting: 0,
      failed: 0,
      running: 0,
      finished: 2,
      outcomes: { rejected: 1, approved: 1 },
    }), { text: '2 finished · 1 approved · 1 rejected', rate: 100 });
  });

  it('should list waiting, running and failed runs only when there are some, and rate runs by status', () => {
    assert.deepStrictEqual(describeRuns({
      total: 7,
      done: 3,
      rejected: 1,
      waiting: 1,
      failed: 1,
      running: 1,
      finished: 4,
      outcomes: { approved: 2, completed: 1, more_info_requested: 1 },
    }), {
      text: '4 finished · 2 approved · 1 completed · 1 more info requested · 1 waiting · 1 running · 1 failed',
      rate: 80,
    });
    assert.deepStrictEqual(describeRuns({ total: 1, waiting: 1 }), { text: '1 waiting', rate: null });
  });

  it('should fall back to the final statuses from a gateway without outcomes', () => {
    assert.deepStrictEqual(describeRuns({
      total: 2, done: 1, rejected: 1, waiting: 0, failed: 0, running: 0,
    }), { text: '2 finished · 1 completed · 1 rejected', rate: 100 });
  });

  it('should say nothing without real runs', () => {
    assert.strictEqual(describeRuns({ total: 0, tests: 3 }), null);
    assert.strictEqual(describeRuns(), null);
  });
});
