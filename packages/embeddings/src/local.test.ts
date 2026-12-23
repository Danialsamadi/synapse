import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LocalEmbeddingProvider } from "./local.js";

describe("LocalEmbeddingProvider.isCachedOffline", () => {
  it("returns false when model directory is absent and true when snapshots or onnx exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "synapse-hf-cache-"));
    try {
      assert.equal(LocalEmbeddingProvider.isCachedOffline("Xenova/all-MiniLM-L6-v2", dir), false);

      mkdirSync(join(dir, "models--Xenova--all-MiniLM-L6-v2", "snapshots"), { recursive: true });
      assert.equal(LocalEmbeddingProvider.isCachedOffline("Xenova/all-MiniLM-L6-v2", dir), true);

      mkdirSync(join(dir, "models--Xenova--bge-small-en-v1.5", "onnx"), { recursive: true });
      assert.equal(LocalEmbeddingProvider.isCachedOffline("Xenova/bge-small-en-v1.5", dir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads HF_HUB_CACHE when cacheDir is not passed explicitly", () => {
    const dir = mkdtempSync(join(tmpdir(), "synapse-hf-env-"));
    const prev = process.env.HF_HUB_CACHE;
    process.env.HF_HUB_CACHE = dir;
    try {
      assert.equal(LocalEmbeddingProvider.isCachedOffline(), false);
      mkdirSync(join(dir, "models--Xenova--all-MiniLM-L6-v2", "snapshots"), { recursive: true });
      assert.equal(LocalEmbeddingProvider.isCachedOffline(), true);
    } finally {
      if (prev === undefined) delete process.env.HF_HUB_CACHE;
      else process.env.HF_HUB_CACHE = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
