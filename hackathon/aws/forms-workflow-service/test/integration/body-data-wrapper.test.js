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
// The consumer template's body data wrapper (unchanged), as the single POST path uses it.
import assert from 'assert';
import { Request, Response } from '@adobe/fetch';
import wrap from '@adobe/helix-shared-wrap';
import bodyData from '../../src/support/body-data-wrapper.js';

async function dataOf(request, opts) {
  let seen;
  const main = wrap(async (req, context) => {
    seen = context.data;
    return new Response('ok');
  }).with(bodyData, opts);
  const response = await main(request, { log: { info: () => {} } });
  return { data: seen, status: response.status };
}

describe('body data wrapper (template)', () => {
  it('reads JSON bodies', async () => {
    const { data } = await dataOf(new Request('https://x/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ formSourceUrl: 'https://f', data: { a: 1 } }) }));
    assert.deepEqual(data, { formSourceUrl: 'https://f', data: { a: 1 } });
  });

  it('reads url-encoded bodies and query strings, with arrays and coercion', async () => {
    const body = 'n=1.5&i=-3&b=true&list[]=a&list[]=b&pos[1]=y&pos[0]=x&many=1&many=2&s=text';
    const { data } = await dataOf(new Request('https://x/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }), {
      coerceNumber: true, coerceInt: true, coerceBoolean: true,
    });
    assert.deepEqual({ ...data }, {
      n: 1.5, i: -3, b: true, list: ['a', 'b'], pos: ['x', 'y'], many: [1, 2], s: 'text',
    });
    const query = await dataOf(new Request('https://x/?source=aws.events'));
    assert.equal(query.data.source, 'aws.events');
  });

  it('reads multipart bodies (fields and files)', async () => {
    const form = new FormData();
    form.append('name', 'Maya');
    form.append('photo', new Blob(['png-bytes'], { type: 'image/png' }), 'bumper.png');
    const encoded = new globalThis.Request('https://x/', { method: 'POST', body: form });
    const { data } = await dataOf(new Request('https://x/', {
      method: 'POST', headers: { 'content-type': encoded.headers.get('content-type') }, body: Buffer.from(await encoded.arrayBuffer()),
    }));
    assert.equal(data.fields.name, 'Maya');
    assert.deepEqual([data.files[0].fileName, data.files[0].mimeType, data.files[0].content.toString()], ['bumper.png', 'image/png', 'png-bytes']);
  });

  it('answers 400 for a body it can\'t parse', async () => {
    const { status } = await dataOf(new Request('https://x/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }));
    assert.equal(status, 400);
  });
});
