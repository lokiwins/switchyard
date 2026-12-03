/*
 * The programs that serve models on your own machine, which a Pydantic AI lead
 * (Start ▾ › Lead with Pydantic AI, see src/pydantic-lead.js) can run on: each
 * named by the provider part of Settings › Leads' model ("lmstudio:qwen3.5-9b"),
 * with the address it serves its OpenAI-style API at unless told otherwise.
 * Any other provider ("openai:…", "anthropic:…") is a hosted one, left to Pydantic AI.
 */

export interface LocalServer {
  readonly id: string;
  readonly label: string;
  // Where it listens out of the box; null when there's no usual address and Settings › Leads must give one.
  readonly url: string | null;
}

export const LOCAL_SERVERS: readonly LocalServer[] = Object.freeze([
  Object.freeze({ id: 'ollama', label: 'Ollama', url: 'http://localhost:11434/v1' }),
  Object.freeze({ id: 'lmstudio', label: 'LM Studio', url: 'http://localhost:1234/v1' }),
  Object.freeze({ id: 'llamacpp', label: 'llama.cpp (llama-server)', url: 'http://localhost:8080/v1' }),
  Object.freeze({ id: 'vllm', label: 'vLLM', url: 'http://localhost:8000/v1' }),
  // LocalAI, Jan, llamafile, MLX (mlx_lm.server), KoboldCpp…: anything serving the OpenAI API, at the address you give.
  Object.freeze({ id: 'openai-compatible', label: 'Another OpenAI-compatible server', url: null }),
]);

/** The local server a model name's provider part names, or null for a hosted provider. */
export function localServerOf(model: string): LocalServer | null {
  const provider = model.slice(0, model.indexOf(':'));
  return LOCAL_SERVERS.find((server) => server.id === provider) ?? null;
}
