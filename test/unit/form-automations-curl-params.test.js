/* eslint-env mocha */
import assert from 'assert';
import {
  fixParameter, literals, makeParameter, previewRequest, renameParameter, requestFields,
  suggestName,
} from '../../tools/form-automations/views/curl-params.js';

// what the gateway's cURL import returns for Mailtrap's sandbox sample
const mailtrap = () => ({
  name: 'create_send',
  method: 'POST',
  path: '/send/12345',
  query: {},
  headers: {},
  body: {
    from: { email: 'hello@example.com', name: 'Mailtrap Test' },
    to: [{ email: 'to@example.com' }],
    subject: 'You are awesome!',
    text: 'Congrats',
  },
  bodyEncoding: 'json',
  params: [],
});

const find = (action, label) => literals(action).find((l) => l.label.startsWith(label));

describe('Form Automations: make parameter (cURL import)', () => {
  it('lists the id-like path segments, query values and body leaves', () => {
    const items = literals({ ...mailtrap(), query: { region: 'eu' } });
    assert.deepStrictEqual(items.map((i) => i.label), [
      'path: 12345',
      'query region: eu',
      'from.email: "hello@example.com"',
      'from.name: "Mailtrap Test"',
      'to[0].email: "to@example.com"',
      'subject: "You are awesome!"',
      'text: "Congrats"',
    ]);
  });

  it('keeps ids as text, so leading zeros and long ids survive', () => {
    const action = { method: 'GET', path: '/accounts/00012345/channels/1234567890123456789' };
    assert.deepStrictEqual(literals(action).map((i) => i.value), ['00012345', '1234567890123456789']);
  });

  it('never offers credential-like fields as parameters', () => {
    const action = {
      method: 'POST', path: '/x', query: { apiKey: 'k1' }, body: { api_secret: 's1', to: 'a@b.c' },
    };
    assert.deepStrictEqual(literals(action).map((i) => i.label), ['to: "a@b.c"']);
  });

  it('skips values that are already {{parameters}} and version segments', () => {
    const action = { ...mailtrap(), path: '/v2/send/{{inboxId}}', body: { to: '{{to}}', text: 'hi {{name}}' } };
    assert.deepStrictEqual(literals(action).map((i) => i.label), []);
  });

  it('suggests names from the value\'s place, without clashing', () => {
    const action = mailtrap();
    assert.strictEqual(suggestName(find(action, 'to[0].email')), 'toEmail');
    assert.strictEqual(suggestName(find(action, 'subject')), 'subject');
    assert.strictEqual(suggestName(find(action, 'path')), 'sendId');
    assert.strictEqual(suggestName(find(action, 'subject'), ['subject']), 'subject2');
    const twilio = { method: 'POST', path: '/Accounts/AC0123/Messages.json' };
    assert.strictEqual(suggestName(literals(twilio)[0]), 'accountId');
  });

  it('turns a value into {{name}} with a required parameter typed from it, the value as example', () => {
    let action = mailtrap();
    action = makeParameter(action, find(action, 'to[0].email'), 'toEmail');
    action = makeParameter(action, find(action, 'path'), 'inboxId');
    assert.strictEqual(action.body.to[0].email, '{{toEmail}}');
    assert.strictEqual(action.path, '/send/{{inboxId}}');
    assert.deepStrictEqual(action.params, [
      {
        name: 'toEmail', type: 'string', required: true, description: '', example: 'to@example.com',
      },
      {
        name: 'inboxId', type: 'string', required: true, description: '', example: '12345',
      },
    ]);
    assert.strictEqual(mailtrap().body.to[0].email, 'to@example.com', 'the input is not changed');
  });

  it('makes query values and whole bodies parameters too', () => {
    let action = { method: 'GET', path: '/search', query: { limit: '10' } };
    action = makeParameter(action, literals(action)[0], 'limit');
    assert.deepStrictEqual(action.query, { limit: '{{limit}}' });
    let flag = { method: 'POST', path: '/x', body: { enabled: true } };
    flag = makeParameter(flag, literals(flag)[0], 'enabled');
    assert.deepStrictEqual(flag.params[0].type, 'boolean');
  });

  it('makes an element of a list of addresses a parameter (Resend: "to": ["you@example.com"])', () => {
    let resend = {
      method: 'POST',
      path: '/emails',
      body: {
        from: 'Acme Claims <onboarding@resend.dev>', to: ['you@example.com'], subject: 'Claim received', text: 'Thanks',
      },
      params: [],
    };
    const to = find(resend, 'to[0]');
    assert.equal(suggestName(to), 'to');
    resend = makeParameter(resend, to, 'to');
    assert.deepStrictEqual(resend.body.to, ['{{to}}']);
    assert.deepStrictEqual(resend.params, [{
      name: 'to', type: 'string', required: true, description: '', example: 'you@example.com',
    }]);
  });

  it('previews the request with {{parameters}} in place, JSON or form-encoded', () => {
    const json = previewRequest('https://sandbox.api.mailtrap.io/api/', { ...mailtrap(), body: { to: '{{toEmail}}' } });
    assert.strictEqual(json, 'POST https://sandbox.api.mailtrap.io/api/send/12345\ncontent-type: application/json\n\n{\n  "to": "{{toEmail}}"\n}');
    const form = previewRequest('https://api.twilio.com/2010-04-01', {
      method: 'POST', path: '/Accounts/AC1/Messages.json', bodyEncoding: 'form', body: { To: '{{to}}', Body: 'Hi' },
    });
    assert.match(form, /content-type: application\/x-www-form-urlencoded\n\nTo=\{\{to\}\}&Body=Hi$/);
    assert.strictEqual(previewRequest('https://h', { method: 'GET', path: '/p', query: { q: '{{q}}' } }), 'GET https://h/p?q={{q}}');
  });

  describe('Values in the request (filled in per automation, or fixed)', () => {
    // what the gateway's cURL import returns for Resend's own sample
    const resend = () => ({
      name: 'create_email',
      method: 'POST',
      path: '/emails',
      query: {},
      headers: {},
      body: {
        from: 'Acme <onboarding@resend.dev>', to: ['{{to}}'], subject: '{{subject}}', html: '{{html}}',
      },
      bodyEncoding: 'json',
      params: [
        { name: 'to', example: 'delivered@resend.dev' },
        { name: 'subject', example: 'hello world' },
        { name: 'html', example: '<p>it works!</p>' },
      ],
    });

    it('should list every value with its sample and whether a step fills it in', () => {
      const rows = requestFields(resend());
      assert.deepStrictEqual(rows.map((r) => [r.key, r.param, r.value]), [
        ['from', null, 'Acme <onboarding@resend.dev>'],
        ['to[0]', 'to', 'delivered@resend.dev'],
        ['subject', 'subject', 'hello world'],
        ['html', 'html', '<p>it works!</p>'],
      ]);
      const twilio = requestFields({
        path: '/Accounts/AC1/Messages/{{sid}}', query: { limit: '5', api_key: 'x' }, body: { To: '{{to}}', Body: 'Hi' }, params: [{ name: 'to' }],
      });
      assert.deepStrictEqual(twilio.map((r) => [r.where, r.key, r.param]), [
        ['path', 'path /Accounts/…', null], ['path', 'path /Messages/…', 'sid'], ['query', '?limit', null], ['body', 'To', 'to'], ['body', 'Body', null],
      ], 'credentials aren\'t listed');
    });

    it('should switch a value either way, keeping the sample, and rename a parameter everywhere', () => {
      const to = requestFields(resend()).find((r) => r.key === 'to[0]');
      const fixed = fixParameter(resend(), to);
      assert.deepStrictEqual(fixed.body.to, ['delivered@resend.dev']);
      assert.deepStrictEqual(fixed.params.map((p) => p.name), ['subject', 'html'], 'unused parameters go');
      const again = requestFields(fixed).find((r) => r.key === 'to[0]');
      const filled = makeParameter(fixed, again, suggestName(again, ['subject', 'html']));
      assert.deepStrictEqual(filled.body.to, ['{{to}}']);
      assert.deepStrictEqual(filled.params.at(-1), {
        name: 'to', type: 'string', required: true, description: '', example: 'delivered@resend.dev',
      });
      const renamed = renameParameter(filled, 'html', 'content');
      assert.strictEqual(renamed.body.html, '{{content}}');
      assert.deepStrictEqual(renamed.params.map((p) => p.name), ['subject', 'content', 'to']);
      const noSample = { ...resend(), params: [{ name: 'to' }] };
      assert.strictEqual(fixParameter(noSample, requestFields(noSample)[1]), noSample, 'nothing to fix it to without a sample');
    });
  });
});
