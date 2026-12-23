import { loadEmbeddingConfig, loadLlmConfig } from "@synapse/core";
import {
  HashEmbeddingProvider,
  LocalEmbeddingProvider,
  NgramEmbeddingProvider,
  OpenAiEmbeddingProvider,
  type EmbeddingProvider,
} from "@synapse/embeddings";
import { ClaudeCliLlm, FakeLlm, OpenAiCompatLlm, type LlmClient } from "./jobs/llm.js";

let reported = false;

export function createEmbedder(): EmbeddingProvider {
  const cfg = loadEmbeddingConfig();
  const embedder = ((): EmbeddingProvider => {
    switch (cfg.provider) {
      case "openai":
        return new OpenAiEmbeddingProvider({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
        });
      case "ngram":
        return new NgramEmbeddingProvider(
          process.env.SYNAPSE_EMBED_DIMENSIONS ? cfg.dimensions : 256,
        );
      case "local":
        return process.env.SYNAPSE_EMBED_MODEL
          ? new LocalEmbeddingProvider(process.env.SYNAPSE_EMBED_MODEL)
          : new LocalEmbeddingProvider();
      case "hash":
      default:
        if (!process.env.SYNAPSE_EMBED_PROVIDER) {
          const modelId = process.env.SYNAPSE_EMBED_MODEL;
          if (LocalEmbeddingProvider.isCachedOffline(modelId)) {
            return modelId ? new LocalEmbeddingProvider(modelId) : new LocalEmbeddingProvider();
          }
        }
        return new HashEmbeddingProvider();
    }
  })();
  // Startup report on stderr (safe under stdio MCP), once per process: which
  // provider is active and whether its vectors mean anything.
  if (!reported) {
    reported = true;
    if (embedder.semantic === false) {
      console.error(
        `[synapse] embeddings: ${embedder.model} — NOT semantic. Vector similarity is disabled; ` +
          "retrieval uses FTS5 keyword search + importance/recency/confidence. For real semantic recall set " +
          "SYNAPSE_EMBED_PROVIDER=openai (any OpenAI-compatible endpoint, incl. Ollama) or " +
          "SYNAPSE_EMBED_PROVIDER=local (needs the optional @huggingface/transformers install). " +
          "After switching, run: synapse-os reembed",
      );
    } else {
      console.error(`[synapse] embeddings: ${embedder.model} (semantic)`);
    }
  }
  return embedder;
}

export function createLlm(): LlmClient {
  // No API key needed: shells out to the local `claude -p` CLI (Claude Code auth).
  if (process.env.SYNAPSE_LLM_PROVIDER === "claude-cli") {
    return new ClaudeCliLlm({ model: process.env.SYNAPSE_LLM_MODEL ?? "haiku" });
  }
  const cfg = loadLlmConfig();
  return new OpenAiCompatLlm(cfg);
}

export function createFakeLlm(responses: string[]): LlmClient {
  return new FakeLlm(responses);
}
