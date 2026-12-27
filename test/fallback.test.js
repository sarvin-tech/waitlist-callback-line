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

test('reads the wait from a rate-limit message', async () => {
  const { retryAfterMs } = await import('../src/llm/openaiCompatible.js');
  assert.equal(retryAfterMs('Rate limit reached. Please try again in 1.25s. Need more tokens?'), 1250);
  assert.equal(retryAfterMs('Please try again in 850ms'), 850);
  assert.equal(retryAfterMs('bad key'), null);
});

test('falls back to a second provider when the first is rate limited', async () => {
  const { createAgentFactory } = await import('../src/llm/index.js');
  const hosts = [];
  const fetchImpl = async (url) => {
    hosts.push(new URL(url).host);
    if (url.startsWith('https://a.example')) return { ok: false, status: 429, text: async () => 'daily limit, try again in 20m' };
    return sse('from b');
  };
  const factory = createAgentFactory({
    provider: 'openai-compatible', apiKey: 'k1', baseUrl: 'https://a.example/v1', model: 'm1', fetchImpl,
    fallback: { apiKey: 'k2', baseUrl: 'https://b.example/v1', model: 'm2' },
  });
  const out = await factory({}).complete({ messages: [], tools: [] });
  assert.equal(out.content, 'from b');
  assert.deepEqual(hosts, ['a.example', 'b.example']);
});

test('reads a plain JSON body when the gateway ignores streaming', async () => {
  const { OpenAICompatibleAgent } = await import('../src/llm/openaiCompatible.js');
  const body = JSON.stringify({ choices: [{ message: { content: 'plain hello' } }] });
  const fetchImpl = async () => ({ ok: true, status: 200, body: [new TextEncoder().encode(body)] });
  const agent = new OpenAICompatibleAgent({ apiKey: 'k', baseUrl: 'https://x.example/v1', model: 'm', fetchImpl });
  const out = await agent.complete({ messages: [], tools: [] });
  assert.equal(out.content, 'plain hello');
});

test('an empty answer is an error the next provider can take over', async () => {
  const { OpenAICompatibleAgent } = await import('../src/llm/openaiCompatible.js');
  const fetchImpl = async () => ({ ok: true, status: 200, body: [new TextEncoder().encode('OK')] });
  const agent = new OpenAICompatibleAgent({ apiKey: 'k', baseUrl: 'https://x.example/v1', model: 'm', fetchImpl });
  await assert.rejects(agent.complete({ messages: [], tools: [] }), (e) => e.status === 502);
});
