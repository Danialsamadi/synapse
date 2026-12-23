import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EmbeddingProvider } from "./index.js";

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Local embeddings via transformers.js (default all-MiniLM-L6-v2, 384 dims,
 * quantized). No API key; the model downloads once to the HF cache on first
 * use. Any HF feature-extraction ONNX model id works (e.g. Xenova/bge-small-en-v1.5).
 * After changing models, run `synapse reembed` so stored vectors match.
 */
export class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  private readonly modelId: string;
  private pipe: Promise<(texts: string[], opts: object) => Promise<{ tolist(): number[][] }>> | null =
    null;

  constructor(modelId = DEFAULT_MODEL) {
    this.modelId = modelId;
    this.model = `local:${modelId}`;
  }

  static isCachedOffline(modelId = DEFAULT_MODEL, cacheDir?: string): boolean {
    try {
      createRequire(import.meta.url).resolve("@huggingface/transformers");
    } catch {
      return false;
    }
    const hubDir =
      cacheDir ??
      process.env.HF_HUB_CACHE ??
      join(process.env.HF_HOME ?? join(homedir(), ".cache", "huggingface"), "hub");
    const modelDir = join(hubDir, `models--${modelId.replaceAll("/", "--")}`);
    return isDir(join(modelDir, "onnx")) || isDir(join(modelDir, "snapshots"));
  }

  private load() {
    this.pipe ??= import("@huggingface/transformers").then(
      ({ pipeline }) =>
        pipeline("feature-extraction", this.modelId, { dtype: "q8" }) as never,
      (err: unknown) => {
        throw new Error(
          "SYNAPSE_EMBED_PROVIDER=local needs the optional @huggingface/transformers package " +
            "(large: pulls the ONNX runtime). Install it next to synapse-os: npm i @huggingface/transformers. " +
            "Lighter alternative with real embeddings: SYNAPSE_EMBED_PROVIDER=openai " +
            "SYNAPSE_EMBED_BASE_URL=http://localhost:11434/v1 SYNAPSE_EMBED_MODEL=nomic-embed-text (Ollama). " +
            `Underlying error: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
    return this.pipe;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const pipe = await this.load();
    const out = await pipe(texts, { pooling: "mean", normalize: true });
    return out.tolist();
  }
}
