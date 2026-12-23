import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Database from "better-sqlite3";
import { MemoryRepository } from "./memory-repository.js";

describe("MemoryRepository", () => {
  it("creates and gets a memory", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const created = repo.create({
      userId: "local",
      type: "semantic",
      content: "User lives in Toronto",
      tags: ["location"],
    });
    const got = repo.get(created.id);
    assert.ok(got);
    assert.equal(got.content, "User lives in Toronto");
    assert.equal(got.status, "active");
    assert.equal(got.type, "semantic");
    repo.close();
  });

  it("soft-deletes", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const created = repo.create({
      userId: "local",
      type: "procedural",
      content: "Prefer concise bullets",
    });
    assert.equal(repo.softDelete(created.id), true);
    const got = repo.get(created.id);
    assert.equal(got?.status, "deleted");
    repo.close();
  });

  it("updates content, status and tags", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "Lives in Toronto" });
    const updated = repo.update(m.id, { status: "superseded", tags: ["location"] });
    assert.equal(updated?.status, "superseded");
    assert.deepEqual(updated?.tags, ["location"]);
    assert.notEqual(updated?.updatedAt, undefined);
    assert.equal(repo.update("nope", { status: "archived" }), null);
    repo.close();
  });

  it("dedupes active by content hash", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const a = repo.create({
      userId: "local",
      type: "semantic",
      content: "Likes TypeScript",
    });
    const dup = repo.findActiveByContentHash(
      "local",
      "semantic",
      "likes typescript",
    );
    assert.equal(dup?.id, a.id);
    repo.close();
  });

  it("adds and reads links in both directions", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const fact = repo.create({ userId: "local", type: "semantic", content: "Lives in Vancouver" });
    const ep = repo.create({ userId: "local", type: "episodic", content: "Said they moved to Vancouver" });
    repo.addLink(ep.id, fact.id, "supports");
    repo.addLink(ep.id, fact.id, "supports"); // idempotent
    const links = repo.getLinks(fact.id);
    assert.equal(links.length, 1);
    assert.equal(links[0]?.rel, "supports");
    // memory.links carries outgoing links; incoming only for symmetric rels
    assert.equal(repo.get(ep.id)?.links[0]?.targetId, fact.id);
    assert.equal(repo.get(fact.id)?.links.length, 0);
    const rival = repo.create({ userId: "local", type: "semantic", content: "Lives in Toronto" });
    repo.addLink(rival.id, fact.id, "contradicts");
    assert.deepEqual(repo.get(fact.id)?.links, [{ rel: "contradicts", targetId: rival.id }]);
    repo.close();
  });

  it("stores quarantine and audit rows", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    repo.addQuarantine("extraction", "{bad json", "parse error");
    assert.equal(repo.listQuarantine().length, 1);
    repo.addAudit("export", "full export");
    repo.close();
  });

  it("saves and reads embeddings", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "Likes espresso" });
    repo.saveEmbedding(m.id, [0.1, 0.2, 0.3], "hash-embed-v0");
    const map = repo.getEmbeddings([m.id, "missing"]);
    const vec = map.get(m.id);
    assert.ok(vec);
    assert.equal(vec.length, 3);
    assert.ok(Math.abs(vec[0]! - 0.1) < 1e-6);
    assert.ok(Math.abs(vec[1]! - 0.2) < 1e-6);
    assert.ok(Math.abs(vec[2]! - 0.3) < 1e-6);
    assert.equal(map.has("missing"), false);
    repo.deleteEmbedding(m.id);
    assert.equal(repo.getEmbeddings([m.id]).size, 0);
    repo.close();
  });

  it("rejects embedding with mismatched dimensions", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "test" });
    repo.saveEmbedding(m.id, [1, 0, 0], "model-a");
    assert.throws(() => {
      repo.saveEmbedding(m.id, [1, 0, 0, 0], "model-b");
    }, /dimension mismatch/);
    repo.close();
  });

  it("creates, updates and queries jobs", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const job = repo.createJob("consolidate", { since: null });
    assert.equal(job.status, "pending");
    repo.updateJob(job.id, "done", { factsAdded: 2 });
    const got = repo.getJob(job.id);
    assert.equal(got?.status, "done");
    assert.equal(repo.lastDoneJob("consolidate")?.id, job.id);
    repo.close();
  });
});

describe("feedback loop", () => {
  it("touchAccessed sets lastAccessedAt", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "fact" });
    assert.equal(m.lastAccessedAt, undefined);
    repo.touchAccessed([m.id]);
    assert.ok(repo.get(m.id)!.lastAccessedAt);
    repo.close();
  });

  it("spaced retrieval hits grow half-life; same-day hits and pinned do not; cap holds", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({
      userId: "local",
      type: "semantic",
      content: "fact",
      decayHalfLifeDays: 100,
    });
    const day = 24 * 60 * 60 * 1000;
    const t0 = Date.now();

    // Immediately after creation: touched but not reinforced (gate not met).
    repo.touchAccessed([m.id], new Date(t0));
    assert.equal(repo.get(m.id)!.decayHalfLifeDays, 100);
    assert.equal(repo.get(m.id)!.lastReinforcedAt, undefined);

    // Two days later: reinforced, half-life × 1.5.
    repo.touchAccessed([m.id], new Date(t0 + 2 * day));
    assert.equal(repo.get(m.id)!.decayHalfLifeDays, 150);
    assert.ok(repo.get(m.id)!.lastReinforcedAt);

    // An hour after that: within the gate, no further growth.
    repo.touchAccessed([m.id], new Date(t0 + 2 * day + 60 * 60 * 1000));
    assert.equal(repo.get(m.id)!.decayHalfLifeDays, 150);

    // Two more days: grows again but capped at 365 (150 × 1.5 = 225; then 337.5; then cap).
    repo.touchAccessed([m.id], new Date(t0 + 4 * day));
    assert.equal(repo.get(m.id)!.decayHalfLifeDays, 225);
    repo.touchAccessed([m.id], new Date(t0 + 6 * day));
    assert.equal(repo.get(m.id)!.decayHalfLifeDays, 337.5);
    repo.touchAccessed([m.id], new Date(t0 + 8 * day));
    assert.equal(repo.get(m.id)!.decayHalfLifeDays, 365);

    // Pinned memories are never reinforced.
    const p = repo.create({
      userId: "local",
      type: "semantic",
      content: "pinned fact",
      decayHalfLifeDays: 100,
      retention: { mode: "pinned" },
    });
    repo.touchAccessed([p.id], new Date(t0 + 2 * day));
    assert.equal(repo.get(p.id)!.decayHalfLifeDays, 100);
    assert.equal(repo.get(p.id)!.lastReinforcedAt, undefined);

    // Reinforcements leave an audit trail; gated no-op touches do not.
    const audits = repo.listAudit("reinforce");
    assert.equal(audits.length, 4);
    assert.deepEqual(JSON.parse(audits[0]!.detail).ids, [m.id]);
    repo.close();
  });

  it("helpful feedback reinforces ungated (×2, capped); pinned and wrong/stale do not", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({
      userId: "local",
      type: "semantic",
      content: "fact",
      decayHalfLifeDays: 100,
    });
    // No spacing gate: works immediately after creation, twice in a row.
    assert.equal(repo.applyFeedback(m.id, "helpful")!.decayHalfLifeDays, 200);
    assert.equal(repo.applyFeedback(m.id, "helpful")!.decayHalfLifeDays, 365);
    assert.ok(repo.get(m.id)!.lastReinforcedAt);
    const fb = repo.listAudit("feedback");
    assert.equal(JSON.parse(fb[0]!.detail).reinforced, true);

    const w = repo.create({ userId: "local", type: "semantic", content: "bad", decayHalfLifeDays: 100 });
    repo.applyFeedback(w.id, "wrong");
    assert.equal(repo.get(w.id)!.decayHalfLifeDays, 100);

    const p = repo.create({
      userId: "local",
      type: "semantic",
      content: "pinned",
      decayHalfLifeDays: 100,
      retention: { mode: "pinned" },
    });
    repo.applyFeedback(p.id, "helpful");
    assert.equal(repo.get(p.id)!.decayHalfLifeDays, 100);
    repo.close();
  });

  it("helpful raises confidence; stale archives; wrong disputes and lowers", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const a = repo.create({ userId: "local", type: "semantic", content: "a" });
    const b = repo.create({ userId: "local", type: "semantic", content: "b" });
    const c = repo.create({ userId: "local", type: "semantic", content: "c" });

    const helped = repo.applyFeedback(a.id, "helpful")!;
    assert.ok(Math.abs(helped.confidence - 1.0) < 1e-9);
    assert.equal(helped.status, "active");

    // stale = was true, aged out: retired without a confidence penalty
    const staled = repo.applyFeedback(b.id, "stale")!;
    assert.ok(Math.abs(staled.confidence - b.confidence) < 1e-9);
    assert.equal(staled.status, "archived");

    const wronged = repo.applyFeedback(c.id, "wrong")!;
    assert.ok(Math.abs(wronged.confidence - (c.confidence - 0.3)) < 1e-9);
    assert.equal(wronged.status, "disputed");

    assert.equal(repo.applyFeedback("nope", "helpful"), null);
    repo.close();
  });

  it("provenance sets default confidence: manual 0.9, tool 0.7", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const manual = repo.create({ userId: "local", type: "semantic", content: "user said" });
    assert.equal(manual.confidence, 0.9);
    const inferred = repo.create({
      userId: "local",
      type: "semantic",
      content: "agent inferred",
      sourceRefs: [{ kind: "tool", id: "mcp", observedAt: new Date().toISOString() }],
    });
    assert.equal(inferred.confidence, 0.7);
    repo.close();
  });

  it("feedback writes an audit-log entry", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "audited fact" });
    repo.applyFeedback(m.id, "stale");
    const entries = repo.listAudit("feedback");
    assert.equal(entries.length, 1);
    assert.deepEqual(JSON.parse(entries[0]!.detail), { id: m.id, verdict: "stale" });
    repo.close();
  });

  it("helpful restores a disputed memory to active", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "redeemed fact" });
    repo.applyFeedback(m.id, "wrong");
    assert.equal(repo.get(m.id)!.status, "disputed");
    const restored = repo.applyFeedback(m.id, "helpful")!;
    assert.equal(restored.status, "active");
    repo.close();
  });
});

describe("entity anchoring", () => {
  it("new write with same entityKey supersedes the old active memory", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const first = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User works at Acme Corp", entityKey: "user.employer",
    });
    assert.deepEqual(first.supersededIds, []);

    const second = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User works at Initech", entityKey: "user.employer",
    });
    assert.deepEqual(second.supersededIds, [first.memory.id]);
    assert.equal(repo.get(first.memory.id)!.status, "superseded");
    assert.ok(
      second.memory.links.some((l) => l.rel === "supersedes" && l.targetId === first.memory.id) ||
        repo.get(second.memory.id)!.links.some((l) => l.rel === "supersedes" && l.targetId === first.memory.id),
    );

    const active = repo.findActiveByEntityKey("local", "user.employer");
    assert.deepEqual(active.map((m) => m.id), [second.memory.id]);
    repo.close();
  });

  it("without entityKey behaves like create, deduping identical content", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const r = repo.createWithEntitySupersede({ userId: "local", type: "semantic", content: "plain fact" });
    assert.deepEqual(r.supersededIds, []);
    assert.equal(r.memory.structured, undefined);
    assert.equal(r.deduped, false);
    const again = repo.createWithEntitySupersede({ userId: "local", type: "semantic", content: "plain fact" });
    assert.equal(again.deduped, true);
    assert.equal(again.memory.id, r.memory.id);
    repo.close();
  });

  it("dedupe with a new entityKey attaches the key and supersedes siblings", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const bare = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User lives in Vancouver",
    });
    const rival = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User lives in Toronto", entityKey: "user.location",
    });

    const r = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User lives in Vancouver", entityKey: "user.location",
    });
    assert.equal(r.deduped, true);
    assert.equal(r.memory.id, bare.memory.id);
    assert.equal(r.memory.structured?.entityKey, "user.location");
    assert.deepEqual(r.supersededIds, [rival.memory.id]);
    assert.equal(repo.get(rival.memory.id)!.status, "superseded");
    repo.close();
  });

  it("different entityKeys never interfere", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const employer = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User works at Acme", entityKey: "user.employer",
    });
    const location = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User lives in Toronto", entityKey: "user.location",
    });
    assert.deepEqual(location.supersededIds, []);
    assert.equal(repo.get(employer.memory.id)!.status, "active");
    repo.close();
  });

  it("entityKey supersession is isolated per user", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const alice = repo.createWithEntitySupersede({
      userId: "alice", type: "semantic", content: "Works at Acme", entityKey: "user.employer",
    });
    const bob = repo.createWithEntitySupersede({
      userId: "bob", type: "semantic", content: "Works at Initech", entityKey: "user.employer",
    });
    assert.deepEqual(bob.supersededIds, []);
    assert.equal(repo.get(alice.memory.id)!.status, "active");
    assert.equal(repo.get(bob.memory.id)!.status, "active");
    repo.close();
  });

  it("entity supersession overrides a pin — truth changes beat retention", () => {
    // ponytail: deliberate — a superseded fact is wrong, and wrong facts don't
    // deserve pin protection. Revisit if pins ever mean "immutable".
    const repo = new MemoryRepository({ path: ":memory:" });
    const pinnedOld = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User works at Acme",
      entityKey: "user.employer", retention: { mode: "pinned", pinReason: "test" },
    });
    const next = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User works at Initech", entityKey: "user.employer",
    });
    assert.deepEqual(next.supersededIds, [pinnedOld.memory.id]);
    assert.equal(repo.get(pinnedOld.memory.id)!.status, "superseded");
    repo.close();
  });

  it("resurrecting a previously superseded value creates a fresh active memory", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const toronto1 = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User lives in Toronto", entityKey: "user.location",
    });
    const vancouver = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User lives in Vancouver", entityKey: "user.location",
    });
    // "Moved back": old Toronto row is superseded, so dedupe (active-only) misses it.
    const toronto2 = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "User lives in Toronto", entityKey: "user.location",
    });
    assert.equal(toronto2.deduped, false);
    assert.notEqual(toronto2.memory.id, toronto1.memory.id);
    assert.deepEqual(toronto2.supersededIds, [vancouver.memory.id]);

    const active = repo.findActiveByEntityKey("local", "user.location");
    assert.deepEqual(active.map((m) => m.id), [toronto2.memory.id]);
    assert.equal(repo.get(toronto1.memory.id)!.status, "superseded");
    assert.equal(repo.get(vancouver.memory.id)!.status, "superseded");
    repo.close();
  });
});

describe("audit event logging", () => {
  it("create() logs a write audit event with source", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    repo.create({ userId: "local", type: "semantic", content: "test fact", source: "mcp" });
    const events = repo.listAudit("write");
    assert.equal(events.length, 1);
    const detail = JSON.parse(events[0]!.detail);
    assert.equal(detail.type, "semantic");
    assert.equal(detail.source, "mcp");
    assert.match(detail.contentPreview, /test fact/);
    repo.close();
  });

  it("create() defaults source to api", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    repo.create({ userId: "local", type: "semantic", content: "fact" });
    const events = repo.listAudit("write");
    assert.equal(JSON.parse(events[0]!.detail).source, "api");
    repo.close();
  });

  it("createWithEntitySupersede() logs supersede events", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const first = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "works at Acme", entityKey: "user.employer",
    });
    const second = repo.createWithEntitySupersede({
      userId: "local", type: "semantic", content: "works at Initech", entityKey: "user.employer",
    });
    const supersedeEvents = repo.listAudit("supersede");
    assert.ok(supersedeEvents.length >= 1);
    const detail = JSON.parse(supersedeEvents[0]!.detail);
    assert.equal(detail.winnerId, second.memory.id);
    assert.equal(detail.loserId, first.memory.id);
    assert.equal(detail.via, "entityKey");
    repo.close();
  });

  it("listAudit supports limit parameter, newest first", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    for (let i = 0; i < 5; i++) repo.addAudit("test", `event-${i}`);
    const all = repo.listAudit("test");
    assert.equal(all.length, 5);
    const limited = repo.listAudit("test", 3);
    assert.equal(limited.length, 3);
    assert.ok(limited[0]!.id > limited[1]!.id);
    repo.close();
  });

  it("pruneAudit keeps newest N rows", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    for (let i = 0; i < 10; i++) repo.addAudit("test", `event-${i}`);
    repo.pruneAudit(3);
    const remaining = repo.listAudit("test");
    assert.equal(remaining.length, 3);
    assert.match(remaining[0]!.detail, /event-9/);
    repo.close();
  });
});

describe("resolveConflict", () => {
  const disputedPair = (repo: MemoryRepository) => {
    const a = repo.create({ userId: "local", type: "semantic", content: "lives in Toronto" });
    const b = repo.create({ userId: "local", type: "semantic", content: "lives in Vancouver" });
    repo.update(a.id, { status: "disputed" });
    repo.update(b.id, { status: "disputed" });
    return { a, b };
  };

  it("activates the winner, supersedes the loser and links them", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const { a, b } = disputedPair(repo);
    const out = repo.resolveConflict(a.id, b.id);
    assert.equal(out?.winner.status, "active");
    assert.equal(out?.loser.status, "superseded");
    assert.deepEqual(repo.getLinks(a.id), [{ fromId: a.id, toId: b.id, rel: "supersedes" }]);
    repo.close();
  });

  it("unknown loser: returns null and leaves the winner untouched", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const { a } = disputedPair(repo);
    assert.equal(repo.resolveConflict(a.id, "nope"), null);
    assert.equal(repo.get(a.id)?.status, "disputed");
    assert.deepEqual(repo.getLinks(a.id), []);
    repo.close();
  });

  it("unknown winner: returns null and leaves the loser untouched", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const { b } = disputedPair(repo);
    assert.equal(repo.resolveConflict("nope", b.id), null);
    assert.equal(repo.get(b.id)?.status, "disputed");
    repo.close();
  });

  it("same id: returns null and writes nothing", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const { a } = disputedPair(repo);
    assert.equal(repo.resolveConflict(a.id, a.id), null);
    assert.equal(repo.get(a.id)?.status, "disputed");
    assert.deepEqual(repo.getLinks(a.id), []);
    repo.close();
  });

  it("is atomic: a failed link write rolls back both status changes", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const { a, b } = disputedPair(repo);
    repo.addLink = () => { throw new Error("disk full"); };
    assert.throws(() => repo.resolveConflict(a.id, b.id), /disk full/);
    assert.equal(repo.get(a.id)?.status, "disputed");
    assert.equal(repo.get(b.id)?.status, "disputed");
    repo.close();
  });
});

describe("binary Float32 embeddings", () => {
  it("stores vector_blob as raw Float32 bytes and reads Float32Array without JSON.parse", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "vector test" });
    const input = [0.25, -0.5, 0.75, 1.0];
    repo.saveEmbedding(m.id, input, "test-model");

    const db = (repo as unknown as { db: Database.Database }).db;
    const raw = db
      .prepare("SELECT dims, vector_json, vector_blob FROM embeddings WHERE memory_id = ?")
      .get(m.id) as { dims: number; vector_json: string; vector_blob: Buffer | null };
    assert.equal(raw.dims, 4);
    assert.equal(raw.vector_json, "[]");
    assert.ok(Buffer.isBuffer(raw.vector_blob));
    assert.equal(raw.vector_blob.byteLength, 16);

    db.prepare("UPDATE embeddings SET vector_json = 'NOT_JSON' WHERE memory_id = ?").run(m.id);
    const vecs = repo.getEmbeddingVectors([m.id]);
    const vec = vecs.get(m.id);
    assert.ok(vec instanceof Float32Array);
    assert.deepEqual(Array.from(vec), input);
    repo.close();
  });

  it("falls back to vector_json for legacy pre-V5 rows where vector_blob IS NULL", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const m = repo.create({ userId: "local", type: "semantic", content: "legacy vector" });
    const db = (repo as unknown as { db: Database.Database }).db;
    db.prepare(
      `INSERT INTO embeddings (memory_id, dims, vector_json, vector_blob, model, updated_at)
       VALUES (?, 3, '[0.5, -0.25, 1.0]', NULL, 'legacy-model', ?)`,
    ).run(m.id, new Date().toISOString());

    const vecs = repo.getEmbeddingVectors([m.id]);
    const vec = vecs.get(m.id);
    assert.ok(vec instanceof Float32Array);
    assert.deepEqual(Array.from(vec), [0.5, -0.25, 1.0]);
    assert.deepEqual(repo.getEmbeddings([m.id]).get(m.id), [0.5, -0.25, 1.0]);
    repo.close();
  });

  it("chunks getEmbeddingVectors safely beyond 400 IDs", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const ids: string[] = [];
    for (let i = 0; i < 450; i++) {
      const m = repo.create({ userId: "local", type: "semantic", content: `vec item ${i}` });
      repo.saveEmbedding(m.id, [i, 1], "test-model");
      ids.push(m.id);
    }
    const vecs = repo.getEmbeddingVectors(ids);
    assert.equal(vecs.size, 450);
    assert.equal(vecs.get(ids[0]!)![0], 0);
    assert.equal(vecs.get(ids[449]!)![0], 449);
    repo.close();
  });
});

describe("batched link hydration and links_json retirement", () => {
  it("ignores links_json in fromRow and writes empty array in toRow", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const a = repo.create({ userId: "local", type: "semantic", content: "alpha" });
    const b = repo.create({ userId: "local", type: "semantic", content: "beta" });
    repo.addLink(a.id, b.id, "part_of");

    const db = (repo as unknown as { db: Database.Database }).db;
    const raw = db.prepare("SELECT links_json FROM memories WHERE id = ?").get(a.id) as { links_json: string };
    assert.equal(raw.links_json, "[]");

    db.prepare("UPDATE memories SET links_json = 'CORRUPT_JSON' WHERE id = ?").run(a.id);
    const got = repo.get(a.id);
    assert.deepEqual(got?.links, [{ rel: "part_of", targetId: b.id }]);
    const listed = repo.list("local");
    assert.deepEqual(listed.find((m) => m.id === a.id)?.links, [{ rel: "part_of", targetId: b.id }]);
    repo.close();
  });

  it("hydrates links in batched queries without N+1 across >400 memories preserving directionality", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const items = [];
    for (let i = 0; i < 420; i++) {
      items.push(repo.create({ userId: "local", type: "semantic", content: `node ${i}` }));
    }
    repo.addLink(items[0]!.id, items[419]!.id, "related_to");
    repo.addLink(items[1]!.id, items[418]!.id, "contradicts");
    repo.addLink(items[2]!.id, items[417]!.id, "part_of");
    repo.addLink(items[3]!.id, items[416]!.id, "supersedes");

    const db = (repo as unknown as { db: Database.Database }).db;
    let linkQueries = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (/FROM links/i.test(sql)) linkQueries++;
      return origPrepare(sql);
    }) as typeof db.prepare;

    const listed = repo.list("local");
    assert.equal(listed.length, 420);
    assert.ok(linkQueries <= 2, `expected <= 2 batched link queries, got ${linkQueries}`);

    const byId = new Map(listed.map((m) => [m.id, m]));
    assert.deepEqual(byId.get(items[0]!.id)?.links, [{ rel: "related_to", targetId: items[419]!.id }]);
    assert.deepEqual(byId.get(items[419]!.id)?.links, [{ rel: "related_to", targetId: items[0]!.id }]);
    assert.deepEqual(byId.get(items[1]!.id)?.links, [{ rel: "contradicts", targetId: items[418]!.id }]);
    assert.deepEqual(byId.get(items[418]!.id)?.links, [{ rel: "contradicts", targetId: items[1]!.id }]);
    assert.deepEqual(byId.get(items[2]!.id)?.links, [{ rel: "part_of", targetId: items[417]!.id }]);
    assert.deepEqual(byId.get(items[417]!.id)?.links, []);
    assert.deepEqual(byId.get(items[3]!.id)?.links, [{ rel: "supersedes", targetId: items[416]!.id }]);
    assert.deepEqual(byId.get(items[416]!.id)?.links, []);
    repo.close();
  });
});

describe("bi-temporal validity windows", () => {
  it("defaults validFrom to eventTime and supports explicit validFrom, validUntil, and null clear", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const observed = "2024-03-01T00:00:00.000Z";
    const fromObserved = repo.create({
      userId: "local",
      type: "semantic",
      content: "Worked at Acme",
      sourceRefs: [{ kind: "manual", id: "s1", observedAt: observed }],
    });
    assert.equal(fromObserved.validFrom, observed);
    assert.equal(fromObserved.validUntil, undefined);
    assert.equal(repo.get(fromObserved.id)?.validFrom, observed);

    const explicit = repo.create({
      userId: "local",
      type: "semantic",
      content: "Contract role",
      validFrom: "2025-01-01T00:00:00.000Z",
      validUntil: "2025-06-01T00:00:00.000Z",
    });
    assert.equal(repo.get(explicit.id)?.validFrom, "2025-01-01T00:00:00.000Z");
    assert.equal(repo.get(explicit.id)?.validUntil, "2025-06-01T00:00:00.000Z");

    const updated = repo.update(explicit.id, { validFrom: "2025-02-01T00:00:00.000Z", validUntil: null });
    assert.equal(updated?.validFrom, "2025-02-01T00:00:00.000Z");
    assert.equal(updated?.validUntil, undefined);
    assert.equal(repo.get(explicit.id)?.validUntil, undefined);
    repo.close();
  });

  it("stamps validUntil on superseded memories in createWithEntitySupersede and resolveConflict", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const oldJob = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Works at Acme",
      entityKey: "user.employer",
      validFrom: "2023-01-01T00:00:00.000Z",
    });
    const newJob = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Works at Initech",
      entityKey: "user.employer",
      validFrom: "2024-06-01T00:00:00.000Z",
    });
    assert.equal(repo.get(oldJob.memory.id)?.status, "superseded");
    assert.equal(repo.get(oldJob.memory.id)?.validUntil, "2024-06-01T00:00:00.000Z");
    assert.equal(repo.get(newJob.memory.id)?.validUntil, undefined);

    const olderStart = repo.create({
      userId: "local",
      type: "semantic",
      content: "Lives in Toronto",
      validFrom: "2024-05-01T00:00:00.000Z",
    });
    const backdatedWinner = repo.create({
      userId: "local",
      type: "semantic",
      content: "Lives in Vancouver",
      validFrom: "2023-01-01T00:00:00.000Z",
    });
    const resolved = repo.resolveConflict(backdatedWinner.id, olderStart.id);
    assert.equal(resolved?.loser.validUntil, backdatedWinner.createdAt);
    assert.equal(repo.get(olderStart.id)?.validUntil, backdatedWinner.createdAt);
    repo.close();
  });
});

describe("canonical entity keys and aliases", () => {
  it("normalizes variants so camelCase and slash keys supersede the same entity", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const first = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Uses Vim",
      entityKey: "User.FavoriteEditor",
    });
    assert.equal(first.memory.structured?.entityKey, "user.favorite_editor");

    const second = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Uses Neovim",
      entityKey: "user/favorite-editor",
    });
    assert.equal(second.memory.structured?.entityKey, "user.favorite_editor");
    assert.deepEqual(second.supersededIds, [first.memory.id]);
    assert.deepEqual(repo.listActiveEntityKeys("local"), ["user.favorite_editor"]);
    repo.close();
  });

  it("resolves registered aliases and unambiguous bare suffixes", () => {
    const repo = new MemoryRepository({ path: ":memory:" });
    const canonical = repo.registerEntityAlias("CompanyName", "User/Current-Employer", "local");
    assert.equal(canonical, "user.current_employer");

    const first = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Works at Acme",
      entityKey: "user.current_employer",
    });
    const second = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Works at Globex",
      entityKey: "company_name",
    });
    assert.equal(second.memory.structured?.entityKey, "user.current_employer");
    assert.deepEqual(second.supersededIds, [first.memory.id]);

    const third = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Works at Initech",
      entityKey: "current_employer",
    });
    assert.equal(third.memory.structured?.entityKey, "user.current_employer");
    assert.deepEqual(third.supersededIds, [second.memory.id]);

    repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "User is Alice",
      entityKey: "user.name",
    });
    repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Project is Synapse",
      entityKey: "project.name",
    });
    const ambiguous = repo.createWithEntitySupersede({
      userId: "local",
      type: "semantic",
      content: "Bare name",
      entityKey: "name",
    });
    assert.equal(ambiguous.memory.structured?.entityKey, "name");
    assert.deepEqual(ambiguous.supersededIds, []);
    repo.close();
  });
});
