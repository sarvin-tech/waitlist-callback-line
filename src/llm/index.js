import { OpenAICompatibleAgent } from './openaiCompatible.js';
import { ScriptedAgent } from './scriptedAgent.js';
import { FrontDeskScriptedAgent } from '../frontdesk/scriptedAgent.js';

// Returns a function that makes one agent per call.
export function createAgentFactory(llm) {
  if (llm.provider === 'openai-compatible') {
    const providers = [llm, llm.fallback, llm.fallback2].filter((p) => p?.apiKey && p.baseUrl && p.model);
    const make = (p, waitOnLimit) => new OpenAICompatibleAgent({ apiKey: p.apiKey, baseUrl: p.baseUrl, model: p.model, temperature: llm.temperature, reasoningEffort: p.reasoningEffort, maxTokens: llm.maxTokens, waitOnLimit, fetchImpl: llm.fetchImpl });
    // Only the last provider waits out a short rate limit; the others hand over at once.
    const agents = providers.map((p, i) => make(p, i === providers.length - 1));
    const shared = agents.length > 1 ? new ChainAgent(agents) : agents[0] ?? make(llm, true);
    return () => shared; // stateless: all context travels in the message history
  }
  return (ctx) => (ctx.mode === 'front-desk' ? new FrontDeskScriptedAgent(ctx) : new ScriptedAgent(ctx));
}

// Tries each provider in turn: when one is rate limited (429) or failing
// (5xx), unreachable, or the request is too large for it (413), the next answers. Free tiers have small daily caps,
// so two providers keep a demo going.
export class ChainAgent {
  constructor(agents) {
    this.agents = agents;
  }

  get lastModel() {
    return this.last?.lastModel;
  }

  async complete(args) {
    let lastErr;
    for (const agent of this.agents) {
      try {
        const out = await agent.complete(args);
        this.last = agent;
        return out;
      } catch (err) {
        lastErr = err;
        const retryable = !err.status || err.status === 429 || err.status === 413 || err.status >= 500;
        if (!retryable || args.signal?.aborted) throw err;
        console.warn(`provider ${agent.model} failed (${err.status ?? 'no status'}): ${String(err.message).slice(0, 300)}`);
      }
    }
    throw lastErr;
  }
}
