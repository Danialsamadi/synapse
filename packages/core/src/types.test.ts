import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CreateMemoryInputSchema,
  MemorySchema,
  MemoryStatusSchema,
  MemoryTypeSchema,
  RetrieveRequestSchema,
  UpdateMemoryInputSchema,
  normalizeEntityKey,
} from "./index.js";
import { decayPenalty, eventTime, hybridScore, packByTokenBudget } from "./scoring.js";

describe("MemoryTypeSchema", () => {
  it("accepts core types", () => {
    for (const t of ["episodic", "semantic", "procedural", "working"] as const) {
      assert.equal(MemoryTypeSchema.parse(t), t);
    }
  });
});

describe("MemoryStatusSchema", () => {
  it("accepts lifecycle statuses", () => {
    assert.equal(MemoryStatusSchema.parse("superseded"), "superseded");
  });
});

describe("CreateMemoryInputSchema", () => {
  it("defaults userId", () => {
    const parsed = CreateMemoryInputSchema.parse({
      type: "semantic",
      content: "User prefers TypeScript",
    });
    assert.equal(parsed.userId, "local");
  });
});

describe("decayPenalty", () => {
  it("is zero when pinned", () => {
    assert.equal(decayPenalty(100, 30, "pinned"), 0);
  });

  it("grows with age", () => {
    const young = decayPenalty(7, 30, "default");
    const old = decayPenalty(90, 30, "default");
    assert.ok(old > young);
  });
});

describe("hybridScore", () => {
  it("rewards vector match", () => {
    const high = hybridScore({
      vectorSim: 0.9,
      keywordScore: 0,
      importance: 0.5,
      recency: 0.5,
      decay: 0,
      conflictPenalty: 0,
    });
    const low = hybridScore({
      vectorSim: 0.1,
      keywordScore: 0,
      importance: 0.5,
      recency: 0.5,
      decay: 0,
      conflictPenalty: 0,
    });
    assert.ok(high.score > low.score);
  });

  it("rewards confidence so feedback changes rank order", () => {
    const base = {
      vectorSim: 0.5,
      keywordScore: 0,
      importance: 0.5,
      recency: 0.5,
      decay: 0,
      conflictPenalty: 0,
    };
    const trusted = hybridScore({ ...base, confidence: 0.9 });
    const doubted = hybridScore({ ...base, confidence: 0.2 });
    assert.ok(trusted.score > doubted.score);
    assert.ok(trusted.breakdown.confidence > 0);
  });
});

describe("eventTime", () => {
  it("returns earliest parseable observedAt, else createdAt", () => {
    const createdAt = "2026-07-30T00:00:00.000Z";
    assert.equal(eventTime({ createdAt, sourceRefs: [] }), createdAt);
    assert.equal(
      eventTime({
        createdAt,
        sourceRefs: [
          { kind: "note", id: "a", observedAt: "2026-06-01T00:00:00.000Z" },
          { kind: "note", id: "b", observedAt: "2025-01-01T00:00:00.000Z" },
          { kind: "note", id: "c", observedAt: "not a date" },
        ],
      }),
      "2025-01-01T00:00:00.000Z",
    );
    assert.equal(
      eventTime({ createdAt, sourceRefs: [{ kind: "note", id: "x", observedAt: "junk" }] }),
      createdAt,
    );
  });
});

describe("packByTokenBudget", () => {
  it("stops before exceeding budget", () => {
    const items = [
      { content: "aaaa" }, // ~1 token
      { content: "bbbb" },
      { content: "cccc" },
    ];
    const packed = packByTokenBudget(items, 2);
    assert.ok(packed.length <= 2);
  });
});

describe("normalizeEntityKey", () => {
  it("normalizes dotted, camelCase, slash, hyphen, and spaced entity keys", () => {
    assert.equal(normalizeEntityKey("user.favorite_editor"), "user.favorite_editor");
    assert.equal(normalizeEntityKey("User.FavoriteEditor"), "user.favorite_editor");
    assert.equal(normalizeEntityKey("user/current-employer"), "user.current_employer");
    assert.equal(normalizeEntityKey("  user / Favorite  Editor  "), "user.favorite_editor");
    assert.equal(normalizeEntityKey("user..HTTPServer--maxRetries"), "user.http_server_max_retries");
    assert.equal(normalizeEntityKey("___"), "___");
  });
});

describe("bi-temporal schema fields", () => {
  it("accepts validFrom, validUntil, nullable update validUntil, and retrieve asOf", () => {
    const createParsed = CreateMemoryInputSchema.parse({
      type: "semantic",
      content: "Works at Acme",
      validFrom: "2024-01-01T00:00:00Z",
      validUntil: "2025-01-01T00:00:00Z",
    });
    assert.equal(createParsed.validFrom, "2024-01-01T00:00:00Z");
    assert.equal(createParsed.validUntil, "2025-01-01T00:00:00Z");

    const updateClear = UpdateMemoryInputSchema.parse({ validUntil: null });
    assert.equal(updateClear.validUntil, null);

    const retrieveParsed = RetrieveRequestSchema.parse({
      query: "employer",
      asOf: "2024-06-01T00:00:00Z",
    });
    assert.equal(retrieveParsed.asOf, "2024-06-01T00:00:00Z");

    const memoryParsed = MemorySchema.parse({
      id: "mem_1",
      userId: "local",
      type: "semantic",
      status: "active",
      content: "Works at Acme",
      importance: 0.7,
      confidence: 0.9,
      decayHalfLifeDays: 180,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
      validFrom: "2024-01-01T00:00:00Z",
      validUntil: "2025-01-01T00:00:00Z",
      sourceRefs: [],
      links: [],
      tags: [],
      retention: { mode: "default" },
    });
    assert.equal(memoryParsed.validFrom, "2024-01-01T00:00:00Z");
    assert.equal(memoryParsed.validUntil, "2025-01-01T00:00:00Z");
  });
});
