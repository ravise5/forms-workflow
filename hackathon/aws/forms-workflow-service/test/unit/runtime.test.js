/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import assert from 'assert';
import { isUploadOf, localTargetsAllowed } from '../../src/runtime.js';

const SITE = 'ravise5/forms-workflow';

describe('attachment keys', () => {
  it('presigns only the files the collector uploaded for a form of the run\'s site', () => {
    assert.equal(isUploadOf('uploads/main--forms-workflow--ravise5.aem.page/2026-12-10/u1/photos/car.png', SITE), true);
    assert.equal(isUploadOf('uploads/forms.example.com/2026-12-10/u1/photos/car.png', SITE, { WORKFLOW_SITE: SITE }), true, 'a custom domain of the site');
    assert.equal(isUploadOf('uploads/main--other--acme.aem.page/2026-12-10/u1/f/a.png', SITE), false, 'another site\'s upload');
    assert.equal(isUploadOf('runs/secret.json', SITE), false, 'outside the uploads');
    assert.equal(isUploadOf('uploads/main--forms-workflow--ravise5.aem.page/../../x', SITE), false);
    assert.equal(isUploadOf('uploads/forms.example.com/x', SITE), false, 'a custom domain without WORKFLOW_SITE');
    assert.equal(isUploadOf(42, SITE), false);
  });

  it('allows local tool targets only in the dev server, when asked', () => {
    assert.equal(localTargetsAllowed({ WORKFLOW_ALLOW_LOCAL_TARGETS: 'true', HELIX_DEVELOPMENT_SERVER: 'true' }), true);
    assert.equal(localTargetsAllowed({ WORKFLOW_ALLOW_LOCAL_TARGETS: 'true' }), false, 'never in the Lambda');
    assert.equal(localTargetsAllowed({ HELIX_DEVELOPMENT_SERVER: 'true' }), false);
  });
});
