// Runs the Code nodes from workflows/support-inbox.json with mocked n8n globals.
// No n8n needed: `node --test`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const wf = JSON.parse(readFileSync(new URL('../workflows/support-inbox.json', import.meta.url)));
const code = (name) => wf.nodes.find((n) => n.name === name).parameters.jsCode;
const sample = (f) => JSON.parse(readFileSync(new URL(`../samples/${f}`, import.meta.url)));

function run(name, items, { staticData = {}, upstream = [] } = {}) {
  const fn = new Function('$input', '$getWorkflowStaticData', '$', code(name));
  return fn(
    { all: () => items.map((json) => ({ json })) },
    () => staticData,
    () => ({ itemMatching: (i) => ({ json: upstream[i] }) }),
  );
}
const validate = (f, opts) => run('Validate & Redact', [{ body: sample(f) }], opts)[0].json;

// OpenRouter chat-completions response; `model` is whichever model in the list answered.
const llm = (obj, finish_reason = 'stop', model = 'anthropic/claude-haiku-5.5') => ({
  model,
  choices: [{ finish_reason, message: { role: 'assistant', content: JSON.stringify(obj) } }],
});
const good = { category: 'payment_issue', priority: 'urgent', sentiment: 'negative', suggested_action: 'Reverse the duplicate charge.', confidence: 0.93 };

test('strips the customer\'s name, phone, email and address before the LLM call', () => {
  const out = validate('delayed-parcel.json');
  assert.equal(out.status, 'ok');
  const sent = JSON.stringify(out.request);
  for (const pii of ['Sara', 'Khan', '+971 50 123 4567', '123 4567', 'Villa 14', 'Al Barsha']) {
    assert.ok(!sent.includes(pii), `leaked: ${pii}`);
  }
  assert.match(out.redacted_text, /ORD-50121/); // keeps what the model needs
  assert.match(out.redacted_text, /magnesium/);
});

test('strips card numbers, IBANs, emails and Emirates IDs from the text', () => {
  const pay = validate('charged-twice.json');
  for (const pii of ['4111', 'AE07', '0331', 'omar.h@example.com', 'Omar']) {
    assert.ok(!pay.redacted_text.includes(pii), `leaked: ${pii}`);
  }
  assert.match(pay.redacted_text, /AED 249/);
  const eid = validate('adverse-reaction.json');
  assert.ok(!eid.redacted_text.includes('784-1990'), eid.redacted_text);
});

test('rejects payloads with missing fields', () => {
  const out = validate('missing-fields.json');
  assert.equal(out.status, 'rejected');
  assert.match(out.reason, /order_id/);
  assert.match(out.reason, /text/);
});

test('skips messages already processed, retries ones that failed', () => {
  const staticData = { ids: ['wa-0001'] };
  assert.equal(validate('delayed-parcel.json', { staticData }).status, 'duplicate');
  assert.equal(validate('charged-twice.json', { staticData }).status, 'ok');
  assert.deepEqual(staticData.ids, ['wa-0001']); // validation alone does not mark it seen
});

test('asks OpenRouter for a strict JSON schema, with a fallback model', () => {
  const { request } = validate('delayed-parcel.json');
  assert.ok(request.models.length >= 2);
  assert.equal(request.response_format.json_schema.strict, true);
  assert.equal(request.provider.require_parameters, true); // never route to a provider that ignores the schema
  assert.equal(request.messages[0].role, 'system');
});

const upstream = [{ message_id: 'm-9', order_id: 'ORD-9', channel: 'email', redacted_text: 'x' }];
const route = (res) => run('Parse & Route', [res], { upstream })[0].json;

test('confident urgent answer routes to urgent and marks message seen', () => {
  const staticData = {};
  const [out] = run('Parse & Route', [llm(good)], { staticData, upstream });
  assert.equal(out.json.route, 'urgent');
  assert.equal(out.json.redacted_text, 'x'); // passed on for the reply agent
  assert.deepEqual(staticData.ids, ['m-9']);
});

test('records which model answered, so fallbacks are visible', () => {
  assert.equal(route(llm(good, 'stop', 'google/gemini-3.8-flash')).model, 'google/gemini-3.8-flash');
});

test('normal priority routes to queue', () => {
  assert.equal(route(llm({ ...good, priority: 'normal' })).route, 'queue');
});

test('adverse reactions always go to a person, however confident', () => {
  const out = route(llm({ ...good, category: 'adverse_reaction', confidence: 0.99 }));
  assert.equal(out.route, 'human_review');
  assert.match(out.result.review_reason, /adverse/);
});

test('low confidence, refusal, cut-off, bad JSON, error and unknown category go to human review', () => {
  const cases = [
    llm({ ...good, confidence: 0.4 }),
    { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I can\'t help with that.' } }] },
    llm(good, 'length'),
    { choices: [{ finish_reason: 'stop', message: { content: 'not json' } }] },
    { error: { code: 502, message: 'all models failed' } },
    llm({ ...good, category: 'made_up' }),
  ];
  for (const res of cases) {
    const out = route(res);
    assert.equal(out.route, 'human_review', JSON.stringify(res));
    assert.ok(out.result.review_reason);
  }
});
