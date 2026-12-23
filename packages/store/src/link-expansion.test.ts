import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HashEmbeddingProvider } from "@synapse/embeddings";
import { MemoryRepository } from "./memory-repository.js";
import { RetrievalService } from "./retrieval.js";

function setup() {
  const repo = new MemoryRepository({ path: ":memory:" });
  const retrieval = new RetrievalService(repo, new HashEmbeddingProvider());
  const book = repo.create({
    userId: "local",
    type: "semantic",
    content: "Clean Code — book by Robert Martin about maintainable software",
    tags: ["book"],
  });
  const chapter = repo.create({
    userId: "local",
    type: "semantic",
    content: "Chapter two covers meaningful naming: reveal intent, avoid encodings",
    tags: ["book:clean-code", "chapter"],
  });
  repo.addLink(chapter.id, book.id, "part_of");
  return { repo, retrieval, book, chapter };
}

describe("1-hop link expansion", () => {
  it("a chapter hit brings its book along at a discounted score", async () => {
    const { retrieval, book, chapter } = setup();
    const { memories } = await retrieval.retrieve({
      query: "meaningful naming reveal intent",
      userId: "local",
      limit: 8,
    });
    const ids = memories.map((m) => m.id);
    assert.ok(ids.includes(chapter.id));
    assert.ok(ids.includes(book.id));
    const bookHit = memories.find((m) => m.id === book.id)!;
    const chapterHit = memories.find((m) => m.id === chapter.id)!;
    // Direct semantic/keyword hits rank the book too; expansion guarantees
    // presence, and a link-only neighbor carries the link component.
    assert.ok(bookHit.score <= chapterHit.score || bookHit.scoreBreakdown?.link === undefined);
  });

  it("does not follow supersedes links (retired facts stay retired)", async () => {
    const { repo, retrieval } = setup();
    const oldFact = repo.create({ userId: "local", type: "semantic", content: "zzz outdated naming rule" });
    repo.update(oldFact.id, { status: "superseded" });
    const winner = repo.create({ userId: "local", type: "semantic", content: "naming rules current edition" });
    repo.addLink(winner.id, oldFact.id, "supersedes");
    const { memories } = await retrieval.retrieve({ query: "naming rules", userId: "local", limit: 8 });
    assert.ok(!memories.some((m) => m.id === oldFact.id));
  });

  it("expansion never exceeds the requested limit", async () => {
    const { retrieval } = setup();
    const { memories } = await retrieval.retrieve({
      query: "meaningful naming reveal intent",
      userId: "local",
      limit: 1,
    });
    assert.equal(memories.length, 1);
  });
});

describe("degree-damped 2-hop spreading activation", () => {
  it("surfaces 2-hop structural chains and stops at MAX_SPREAD_HOPS = 2", async () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const retrieval = new RetrievalService(repo, new HashEmbeddingProvider());
    const section = repo.create({
      userId: "local",
      type: "semantic",
      content: "Section on quark confinement renormalization",
    });
    const chapter = repo.create({
      userId: "local",
      type: "semantic",
      content: "Chapter covering high-energy field theory",
    });
    const book = repo.create({
      userId: "local",
      type: "semantic",
      content: "Monograph on quantum field dynamics",
    });
    const series = repo.create({
      userId: "local",
      type: "semantic",
      content: "Graduate physics encyclopedia anthology",
    });
    repo.addLink(section.id, chapter.id, "part_of");
    repo.addLink(chapter.id, book.id, "part_of");
    repo.addLink(book.id, series.id, "part_of");

    const { memories } = await retrieval.retrieve({
      query: "quark confinement renormalization",
      userId: "local",
      limit: 8,
    });
    const byId = new Map(memories.map((m) => [m.id, m]));
    assert.ok(byId.has(section.id));
    assert.ok(byId.has(chapter.id));
    assert.ok(byId.has(book.id));
    assert.ok(!byId.has(series.id));

    const s0 = byId.get(section.id)!.score;
    const s1 = byId.get(chapter.id)!.score;
    const s2 = byId.get(book.id)!.score;
    assert.ok(Math.abs(s1 - s0 * 0.5) < 1e-9);
    assert.ok(Math.abs(s2 - s0 * 0.25) < 1e-9);
    repo.close();
  });

  it("follows supports edges and never follows contradicts or supersedes", async () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const retrieval = new RetrievalService(repo, new HashEmbeddingProvider());
    const seed = repo.create({
      userId: "local",
      type: "episodic",
      content: "Benchmark showed zero-copy float32 speedup",
    });
    const supported = repo.create({
      userId: "local",
      type: "semantic",
      content: "Binary storage eliminates parser overhead",
    });
    const contradicted = repo.create({
      userId: "local",
      type: "semantic",
      content: "JSON arrays are fastest for vector scans",
    });
    const superseded = repo.create({
      userId: "local",
      type: "semantic",
      content: "Old text serialization guidance",
    });
    repo.addLink(seed.id, supported.id, "supports");
    repo.addLink(seed.id, contradicted.id, "contradicts");
    repo.addLink(seed.id, superseded.id, "supersedes");

    const { memories } = await retrieval.retrieve({
      query: "zero-copy float32 speedup",
      userId: "local",
      limit: 8,
    });
    const ids = new Set(memories.map((m) => m.id));
    assert.ok(ids.has(seed.id));
    assert.ok(ids.has(supported.id));
    assert.ok(!ids.has(contradicted.id));
    assert.ok(!ids.has(superseded.id));
    repo.close();
  });

  it("damps hub-node neighbors by 1 / (1 + log2(d)) so 1-to-1 links outrank hubs", async () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const retrieval = new RetrievalService(repo, new HashEmbeddingProvider());

    const surgicalSeed = repo.create({
      userId: "local",
      type: "semantic",
      content: "zephyr deployment checklist",
    });
    const surgicalNeighbor = repo.create({
      userId: "local",
      type: "semantic",
      content: "Rollback verification script",
    });
    repo.addLink(surgicalSeed.id, surgicalNeighbor.id, "part_of");

    const hubSeed = repo.create({
      userId: "local",
      type: "semantic",
      content: "zephyr deployment checklist overview",
    });
    const hubNeighbors: string[] = [];
    for (let i = 0; i < 16; i++) {
      const n = repo.create({
        userId: "local",
        type: "semantic",
        content: `Generic wiki note number ${i}`,
      });
      repo.addLink(hubSeed.id, n.id, "related_to");
      hubNeighbors.push(n.id);
    }

    const { memories } = await retrieval.retrieve({
      query: "zephyr deployment checklist",
      userId: "local",
      limit: 20,
    });
    const byId = new Map(memories.map((m) => [m.id, m]));
    const surgicalHit = byId.get(surgicalNeighbor.id)!;
    const hubSeedHit = byId.get(hubSeed.id)!;
    const hubNeighborHit = byId.get(hubNeighbors[0]!)!;
    assert.ok(surgicalHit);
    assert.ok(hubNeighborHit);
    assert.ok(surgicalHit.score > hubNeighborHit.score * 3);
    const expectedHubScore = (hubSeedHit.score * 0.5) / (1 + Math.log2(16));
    assert.ok(Math.abs(hubNeighborHit.score - expectedHubScore) < 1e-9);
    repo.close();
  });

  it("accumulates convergent multi-path activation above single-path while staying below direct seeds", async () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const retrieval = new RetrievalService(repo, new HashEmbeddingProvider());

    const seedA = repo.create({
      userId: "local",
      type: "semantic",
      content: "kestrel outage latency spike",
    });
    const seedB = repo.create({
      userId: "local",
      type: "semantic",
      content: "kestrel outage queue saturation",
    });
    const convergent = repo.create({
      userId: "local",
      type: "semantic",
      content: "Shared database connection pool bottleneck",
    });
    const singlePath = repo.create({
      userId: "local",
      type: "semantic",
      content: "Single dashboard panel link",
    });
    repo.addLink(seedA.id, convergent.id, "part_of");
    repo.addLink(seedB.id, convergent.id, "part_of");
    repo.addLink(seedA.id, singlePath.id, "part_of");

    const { memories } = await retrieval.retrieve({
      query: "kestrel outage",
      userId: "local",
      limit: 8,
    });
    const byId = new Map(memories.map((m) => [m.id, m]));
    const hitA = byId.get(seedA.id)!;
    const hitB = byId.get(seedB.id)!;
    const hitConv = byId.get(convergent.id)!;
    const hitSingle = byId.get(singlePath.id)!;
    assert.ok(hitConv && hitSingle);
    assert.ok(hitConv.score > hitSingle.score);
    assert.ok(hitConv.score < Math.max(hitA.score, hitB.score));
    repo.close();
  });

  it("respects minScore, types, tags, and temporal filters on expanded neighbors", async () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const retrieval = new RetrievalService(repo, new HashEmbeddingProvider());

    const seed = repo.create({
      userId: "local",
      type: "semantic",
      content: "polaris telemetry anomaly alert",
      tags: ["ops"],
      sourceRefs: [{ kind: "manual", id: "s1", observedAt: "2026-06-10T00:00:00Z" }],
    });
    const wrongType = repo.create({
      userId: "local",
      type: "episodic",
      content: "Unrelated episodic incident log",
      tags: ["ops"],
      sourceRefs: [{ kind: "manual", id: "s2", observedAt: "2026-06-10T00:00:00Z" }],
    });
    const wrongTag = repo.create({
      userId: "local",
      type: "semantic",
      content: "Unrelated finance memo",
      tags: ["finance"],
      sourceRefs: [{ kind: "manual", id: "s3", observedAt: "2026-06-10T00:00:00Z" }],
    });
    const tooOld = repo.create({
      userId: "local",
      type: "semantic",
      content: "Archived yearly postmortem",
      tags: ["ops"],
      sourceRefs: [{ kind: "manual", id: "s4", observedAt: "2024-01-01T00:00:00Z" }],
    });
    const matching = repo.create({
      userId: "local",
      type: "semantic",
      content: "Primary alert escalation runbook",
      tags: ["ops"],
      sourceRefs: [{ kind: "manual", id: "s5", observedAt: "2026-06-09T00:00:00Z" }],
    });

    repo.addLink(seed.id, wrongType.id, "part_of");
    repo.addLink(seed.id, wrongTag.id, "part_of");
    repo.addLink(seed.id, tooOld.id, "part_of");
    repo.addLink(seed.id, matching.id, "part_of");

    const filtered = await retrieval.retrieve({
      query: "polaris telemetry anomaly",
      userId: "local",
      types: ["semantic"],
      tags: ["ops"],
      since: "2026-06-01T00:00:00Z",
      limit: 8,
    });
    const filteredIds = new Set(filtered.memories.map((m) => m.id));
    assert.ok(filteredIds.has(seed.id));
    assert.ok(filteredIds.has(matching.id));
    assert.ok(!filteredIds.has(wrongType.id));
    assert.ok(!filteredIds.has(wrongTag.id));
    assert.ok(!filteredIds.has(tooOld.id));

    const seedScore = filtered.memories.find((m) => m.id === seed.id)!.score;
    const matchScore = filtered.memories.find((m) => m.id === matching.id)!.score;
    const bar = (seedScore + matchScore) / 2;
    const strict = await retrieval.retrieve({
      query: "polaris telemetry anomaly",
      userId: "local",
      types: ["semantic"],
      tags: ["ops"],
      since: "2026-06-01T00:00:00Z",
      minScore: bar,
      limit: 8,
    });
    const strictIds = new Set(strict.memories.map((m) => m.id));
    assert.ok(strictIds.has(seed.id));
    assert.ok(!strictIds.has(matching.id));
    repo.close();
  });
});
