// Streaming client for any chat-completions endpoint that speaks the common
// OpenAI-style wire format (hosted APIs, gateways, or a local server).
// Text tokens are forwarded as they arrive so the caller hears the first words
// while the rest of the reply is still being generated.
export class OpenAICompatibleAgent {
  constructor({ apiKey, baseUrl, model, temperature = 0.3, reasoningEffort = '', maxTokens = 0, waitOnLimit = true, fetchImpl = fetch }) {
    if (!apiKey) throw new Error('LLM_API_KEY is not set');
    this.apiKey = apiKey;
    this.baseUrl = (baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    // LLM_MODEL may list several models separated by commas. When the first
    // one answers 429 (rate limit, common on free tiers) the next is tried.
    this.models = String(model || '').split(',').map((m) => m.trim()).filter(Boolean);
    this.model = this.models[0];
    this.temperature = temperature;
    // Optional, for models that think before answering: "low" keeps replies fast.
    this.reasoningEffort = reasoningEffort;
    this.maxTokens = maxTokens; // 0 = provider default
    this.waitOnLimit = waitOnLimit; // false when another provider can answer instead
    this.fetch = fetchImpl;
  }

  async complete(args, retried = false) {
    const models = this.models.length ? this.models : [this.model];
    let lastErr;
    for (const model of models) {
      try {
        const out = await this.completeWith(model, args);
        this.lastModel = model;
        return out;
      } catch (err) {
        lastErr = err;
        if (err.status !== 429 || args.signal?.aborted) throw err;
      }
    }
    // Every model is rate limited. Free tiers reset within seconds, so wait
    // once if the API says the wait is short.
    const wait = retryAfterMs(lastErr?.message);
    if (this.waitOnLimit && !retried && wait !== null && wait <= 4000) {
      await new Promise((r) => setTimeout(r, wait + 100));
      if (!args.signal?.aborted) return this.complete(args, true);
    }
    throw lastErr;
  }

  async completeWith(model, { messages, tools, signal, onToken = () => {} }) {
    const res = await this.fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model,
        temperature: this.temperature,
        stream: true,
        ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
        ...(this.maxTokens ? { max_tokens: this.maxTokens } : {}),
        // Some providers reject a null content even next to tool calls.
        messages: messages.map((m) => (m.content == null ? { ...m, content: '' } : m)),
        ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', function: t })) } : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`LLM request failed: ${res.status} ${text.slice(0, 400)}`);
      err.status = res.status;
      throw err;
    }

    let content = '';
    const calls = [];
    const decoder = new TextDecoder();
    let buffer = '';
    let raw = '';
    let events = 0;
    for await (const chunk of res.body) {
      const piece = decoder.decode(chunk, { stream: true });
      buffer += piece;
      if (raw.length < 4000) raw += piece;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let evt;
        try {
          evt = JSON.parse(data);
        } catch {
          continue;
        }
        events += 1;
        const delta = evt.choices?.[0]?.delta ?? {};
        if (delta.content) {
          content += delta.content;
          onToken(delta.content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? 0;
          calls[i] ??= { id: '', name: '', args: '' };
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].name += tc.function.name;
          if (tc.function?.arguments) calls[i].args += tc.function.arguments;
        }
      }
    }

    // Some gateways answer a streaming request with one plain JSON body.
    if (!events) {
      const body = safeJson(raw.trim());
      const msg = body.choices?.[0]?.message;
      if (msg) {
        if (msg.content) onToken(msg.content);
        return {
          content: msg.content ?? '',
          toolCalls: (msg.tool_calls ?? []).map((c, i) => ({ id: c.id || `call_${i}`, name: c.function?.name ?? '', arguments: safeJson(c.function?.arguments) })),
        };
      }
      const err = new Error(`LLM gave no usable answer: ${raw.slice(0, 300)}`);
      err.status = 502;
      throw err;
    }

    const toolCalls = calls.filter(Boolean).map((c, i) => ({
      id: c.id || `call_${i}`,
      name: c.name,
      arguments: safeJson(c.args),
    }));
    return { content, toolCalls };
  }
}

// "Please try again in 1.234s" / "in 850ms" -> milliseconds, or null.
export function retryAfterMs(message = '') {
  const m = String(message).match(/try again in (\d+(?:\.\d+)?)(ms|s)/i);
  if (!m) return null;
  return Math.ceil(Number(m[1]) * (m[2].toLowerCase() === 's' ? 1000 : 1));
}

function safeJson(s) {
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
