import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverSheet } from '../lib/sheets.js';

const workbook = JSON.stringify({
  default: { data: [{ Name: 'fullName', Type: 'text' }] },
  'submit-action-workflow': { data: [{ Id: '1', AutomationId: 'a' }] },
  ':names': ['default', 'submit-action-workflow'],
  ':version': 3,
  ':type': 'multi-sheet',
});

test('delivers a DA workbook like AEM: default tab, requested tabs, 404', () => {
  assert.deepEqual(JSON.parse(deliverSheet(workbook).body), { data: [{ Name: 'fullName', Type: 'text' }], ':type': 'sheet' });
  assert.deepEqual(JSON.parse(deliverSheet(workbook, ['submit-action-workflow']).body).data, [{ Id: '1', AutomationId: 'a' }]);
  const two = JSON.parse(deliverSheet(workbook, ['submit-action-workflow', 'workflow-labels']).body);
  assert.deepEqual([two[':type'], two[':names']], ['multi-sheet', ['submit-action-workflow']]);
  assert.equal(deliverSheet(workbook, ['nope']).status, 404);
  assert.equal(deliverSheet('{"items":[]}').body, '{"items":[]}', 'other JSON is served as it is');
});
