import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { serveHandler } from '../lib/node.js';

test('serveHandler streams NDJSON as it is produced and aborts request.signal when the client goes away', async () => {
  let clientGone;
  const aborted = new Promise((resolve) => { clientGone = resolve; });
  const server = serveHandler(async (request) => {
    request.signal.addEventListener('abort', () => clientGone(true));
    // one line now, and the rest never: the client must get the first line before the end
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"phase":{"id":"form"}}\n'));
      },
    });
    return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
  }, { port: 0, log: () => {} });
  await once(server, 'listening');
  try {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { signal: controller.signal });
    const { value } = await response.body.getReader().read();
    assert.equal(new TextDecoder().decode(value), '{"phase":{"id":"form"}}\n');
    controller.abort();
    assert.equal(await aborted, true);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
