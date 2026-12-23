import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { embeddingContractTests } from "./contract.test.js";
import { NgramEmbeddingProvider, cosineSimilarity } from "./index.js";

describe("NgramEmbeddingProvider contract", embeddingContractTests(() => new NgramEmbeddingProvider()));

describe("NgramEmbeddingProvider", () => {
  it("exposes semantic flag, model name, unit norm, and configurable dims", async () => {
    const provider = new NgramEmbeddingProvider();
    assert.equal(provider.model, "ngram-embed-v1");
    assert.equal(provider.semantic, true);

    const [vec] = await provider.embed(["TypeScript memory retrieval"]);
    assert.ok(vec);
    assert.equal(vec.length, 256);
    const norm = Math.hypot(...vec);
    assert.ok(Math.abs(norm - 1) < 1e-6);

    const custom = new NgramEmbeddingProvider(128);
    const [small] = await custom.embed(["TypeScript memory retrieval"]);
    assert.equal(small?.length, 128);
  });

  it("ranks morphological and identifier paraphrases well above unrelated distractors", async () => {
    const provider = new NgramEmbeddingProvider();
    const pairs: Array<[string, string, string]> = [
      ["PostgreSQL database connection", "postgres_db connector", "fresh sourdough bread recipe"],
      ["OAuth2 user authentication", "authenticating users via oauth", "mountain bike tire pressure"],
      ["prefer concise TypeScript code", "typescript coding preference", "quarterly tax filing deadline"],
    ];

    for (const [query, paraphrase, distractor] of pairs) {
      const [qv, pv, dv] = await provider.embed([query, paraphrase, distractor]);
      assert.ok(qv && pv && dv);
      const simParaphrase = cosineSimilarity(qv, pv);
      const simDistractor = cosineSimilarity(qv, dv);
      assert.ok(
        simParaphrase > simDistractor + 0.2,
        `expected paraphrase (${simParaphrase.toFixed(3)}) >> distractor (${simDistractor.toFixed(3)}) for "${query}"`,
      );
    }
  });
});
