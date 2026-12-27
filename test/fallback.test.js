import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAICompatibleAgent } from '../src/llm/openaiCompatible.js';

function sse(text) {
  const enc = new TextEncoder();
  const lines = [`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n`, 'data: [DONE]\n'];
  return { ok: true, status: 200, body: (async function* () { for (const l of lines) yield enc.encode(l); })() };
}

test('falls back to the next model on a 429 rate limit', async () => {
  const used = [];
  const fetchImpl = async (_url, init) => {
    const { model } = JSON.parse(init.body);
    used.push(model);
    if (model === 'a') return { ok: false, status: 429, text: async () => 'rate limit' };
    return sse('hello');
  };
  const agent = new OpenAICompatibleAgent({ apiKey: 'k', model: 'a, b', fetchImpl });
  const out = await agent.complete({ messages: [], tools: [] });
  assert.deepEqual(used, ['a', 'b']);
  assert.equal(out.content, 'hello');
});

test('does not fall back on other errors', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, text: async () => 'bad key' });
  const agent = new OpenAICompatibleAgent({ apiKey: 'k', model: 'a,b', fetchImpl });
  await assert.rejects(agent.complete({ messages: [], tools: [] }), /401/);
});
