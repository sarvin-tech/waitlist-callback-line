import { OpenAICompatibleAgent } from './openaiCompatible.js';
import { ScriptedAgent } from './scriptedAgent.js';
import { FrontDeskScriptedAgent } from '../frontdesk/scriptedAgent.js';

// Returns a function that makes one agent per call.
export function createAgentFactory(llm) {
  if (llm.provider === 'openai-compatible') {
    const make = (p) => new OpenAICompatibleAgent({ apiKey: p.apiKey, baseUrl: p.baseUrl, model: p.model, temperature: llm.temperature, reasoningEffort: p.reasoningEffort, fetchImpl: llm.fetchImpl });
    const primary = make(llm);
    const shared = llm.fallback?.apiKey ? new ChainAgent([primary, make(llm.fallback)]) : primary;
    return () => shared; // stateless: all context travels in the message history
  }
  return (ctx) => (ctx.mode === 'front-desk' ? new FrontDeskScriptedAgent(ctx) : new ScriptedAgent(ctx));
}

// Tries each provider in turn: when one is rate limited (429) or failing
// (5xx), the next answers the same request. Free tiers have small daily caps,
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
        const retryable = err.status === 429 || (err.status >= 500 && err.status < 600);
        if (!retryable || args.signal?.aborted) throw err;
      }
    }
    throw lastErr;
  }
}
