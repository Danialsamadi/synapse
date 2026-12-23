import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LocalEmbeddingProvider, NgramEmbeddingProvider } from "@synapse/embeddings";
import { MemoryRepository } from "./memory-repository.js";
import { createEmbedder } from "./providers.js";
import { RetrievalService } from "./retrieval.js";
import { writeMemory } from "./write.js";

describe("createEmbedder", () => {
  it("constructs NgramEmbeddingProvider with default 256 dims and respects SYNAPSE_EMBED_DIMENSIONS", async () => {
    const prevProvider = process.env.SYNAPSE_EMBED_PROVIDER;
    const prevDims = process.env.SYNAPSE_EMBED_DIMENSIONS;
    process.env.SYNAPSE_EMBED_PROVIDER = "ngram";
    delete process.env.SYNAPSE_EMBED_DIMENSIONS;
    try {
      const e1 = createEmbedder();
      assert.ok(e1 instanceof NgramEmbeddingProvider);
      const [v1] = await e1.embed(["hello world"]);
      assert.equal(v1?.length, 256);

      process.env.SYNAPSE_EMBED_DIMENSIONS = "128";
      const e2 = createEmbedder();
      assert.ok(e2 instanceof NgramEmbeddingProvider);
      const [v2] = await e2.embed(["hello world"]);
      assert.equal(v2?.length, 128);
    } finally {
      if (prevProvider === undefined) delete process.env.SYNAPSE_EMBED_PROVIDER;
      else process.env.SYNAPSE_EMBED_PROVIDER = prevProvider;
      if (prevDims === undefined) delete process.env.SYNAPSE_EMBED_DIMENSIONS;
      else process.env.SYNAPSE_EMBED_DIMENSIONS = prevDims;
    }
  });

  it("auto-detects cached LocalEmbeddingProvider when provider is unset and respects explicit hash", () => {
    const dir = mkdtempSync(join(tmpdir(), "synapse-provider-cache-"));
    mkdirSync(join(dir, "models--Xenova--all-MiniLM-L6-v2", "snapshots"), { recursive: true });
    const prevProvider = process.env.SYNAPSE_EMBED_PROVIDER;
    const prevHub = process.env.HF_HUB_CACHE;
    const prevKey = process.env.SYNAPSE_EMBED_API_KEY;
    const prevBase = process.env.SYNAPSE_EMBED_BASE_URL;
    delete process.env.SYNAPSE_EMBED_PROVIDER;
    delete process.env.SYNAPSE_EMBED_API_KEY;
    delete process.env.SYNAPSE_EMBED_BASE_URL;
    process.env.HF_HUB_CACHE = dir;
    try {
      const auto = createEmbedder();
      assert.ok(auto instanceof LocalEmbeddingProvider);

      process.env.SYNAPSE_EMBED_PROVIDER = "hash";
      const explicitHash = createEmbedder();
      assert.equal(explicitHash.model, "hash-embed-v0");
    } finally {
      if (prevProvider === undefined) delete process.env.SYNAPSE_EMBED_PROVIDER;
      else process.env.SYNAPSE_EMBED_PROVIDER = prevProvider;
      if (prevHub === undefined) delete process.env.HF_HUB_CACHE;
      else process.env.HF_HUB_CACHE = prevHub;
      if (prevKey === undefined) delete process.env.SYNAPSE_EMBED_API_KEY;
      else process.env.SYNAPSE_EMBED_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.SYNAPSE_EMBED_BASE_URL;
      else process.env.SYNAPSE_EMBED_BASE_URL = prevBase;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recalls zero-FTS-overlap identifier paraphrases in RetrievalService via NgramEmbeddingProvider", async () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const embedder = new NgramEmbeddingProvider();
    const retrieval = new RetrievalService(repo, embedder);

    const target = await writeMemory(repo, embedder, {
      userId: "local",
      type: "semantic",
      content: "postgres_db_handler",
    });
    assert.ok(!("rejected" in target));
    for (const filler of [
      "fresh sourdough bread recipe",
      "mountain bike tire pressure",
      "quarterly tax filing deadline",
    ]) {
      await writeMemory(repo, embedder, { userId: "local", type: "semantic", content: filler });
    }

    assert.equal(repo.searchKeyword("PostgreSQL database")!.size, 0);
    const res = await retrieval.retrieve({
      query: "PostgreSQL database",
      userId: "local",
      limit: 3,
    });
    assert.equal(res.memories[0]?.id, target.memory.id);
    repo.close();
  });
});
