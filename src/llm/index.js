import { OpenAICompatibleAgent } from './openaiCompatible.js';
import { ScriptedAgent } from './scriptedAgent.js';

// Returns a function that makes one agent per call.
export function createAgentFactory(llm) {
  if (llm.provider === 'openai-compatible') {
    const shared = new OpenAICompatibleAgent({ apiKey: llm.apiKey, baseUrl: llm.baseUrl, model: llm.model });
    return () => shared; // stateless: all context travels in the message history
  }
  return (ctx) => new ScriptedAgent(ctx);
}
