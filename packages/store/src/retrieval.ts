import {
  ageDays,
  decayPenalty,
  eventTime,
  hybridScore,
  packByTokenBudget,
  recencyBoost,
  DEFAULT_RANK_WEIGHTS,
  type Memory,
  type MemoryLink,
  type RankWeights,
  type RetrieveRequest,
  type RetrievedMemory,
} from "@synapse/core";
import { cosineSimilarity, type EmbeddingProvider } from "@synapse/embeddings";
import type { MemoryRepository } from "./memory-repository.js";
import type { LlmClient } from "./jobs/llm.js";
import { parseTimeWindow } from "./time-window.js";

/** Additive boost for members of the best-ranked tag group. */
export const GROUP_BOOST = 0.05;
const SPREAD_RELS = new Set<MemoryLink["rel"]>(["part_of", "related_to", "supports"]);
const MAX_SPREAD_HOPS = 2;
const SPREAD_DECAY = 0.5;
const CONVERGENCE_CAP_RATIO = 0.95;

export class RetrievalService {
  constructor(
    private readonly repo: MemoryRepository,
    private readonly embedder: EmbeddingProvider,
    private readonly weights: RankWeights = DEFAULT_RANK_WEIGHTS,
    private readonly llm?: LlmClient,
  ) {}

  /** Always-on core memory: pinned first, then top-importance active non-working. */
  digest(
    userId: string,
    maxItems = 12,
    tokenBudget?: number,
  ): {
    items: Array<{ id: string; type: Memory["type"]; content: string }>;
    text: string;
    sections: Array<{ label: string; description: string; items: string[] }>;
    truncated: boolean;
  } {
    const nowMs = Date.now();
    const active = this.repo
      .list(userId, { status: "active" })
      .filter((m) => m.type !== "working" && isCurrentlyValid(m, nowMs));
    const pinned = active.filter((m) => m.retention.mode === "pinned");
    const rest = active
      .filter((m) => m.retention.mode !== "pinned")
      .sort((a, b) => b.importance - a.importance);

    // Pinned are never cut (Letta priority-0 semantics); the rest fill what's
    // left of maxItems and the approximate token budget, by importance.
    const estimate = (s: string) => Math.ceil(s.length / 4);
    let budget = tokenBudget ?? Infinity;
    const chosen: Memory[] = [];
    for (const m of pinned) {
      chosen.push(m);
      budget -= estimate(m.content);
    }
    let truncated = false;
    for (const m of rest) {
      if (chosen.length >= maxItems || budget < estimate(m.content)) {
        truncated = true;
        continue;
      }
      chosen.push(m);
      budget -= estimate(m.content);
    }

    const SECTION_META: Record<string, { label: string; description: string }> = {
      procedural: {
        label: "How to work with this user",
        description: "Standing instructions and preferences for how to behave. Follow these.",
      },
      semantic: {
        label: "Facts about the user",
        description: "Durable facts. Treat as current truth unless the user contradicts them.",
      },
      episodic: {
        label: "Notable history",
        description: "Past events for context; use memory_retrieve for details.",
      },
    };
    const sections = Object.entries(SECTION_META)
      .map(([type, meta]) => ({
        ...meta,
        items: chosen.filter((m) => m.type === type).map((m) => m.content),
      }))
      .filter((s) => s.items.length > 0);

    const items = chosen.map((m) => ({ id: m.id, type: m.type, content: m.content }));
    const text = sections
      .map((s) => `## ${s.label}\n(${s.description})\n${s.items.map((i) => `- ${i}`).join("\n")}`)
      .join("\n\n");
    return { items, text, sections, truncated };
  }

  async retrieve(req: RetrieveRequest): Promise<{
    memories: RetrievedMemory[];
    stats: { candidateCount: number; latencyMs: number };
  }> {
    const start = performance.now();
    const parsedAsOf = req.asOf ? new Date(req.asOf) : undefined;
    const asOfDate = parsedAsOf && !Number.isNaN(parsedAsOf.getTime()) ? parsedAsOf : undefined;
    const parsedNow = req.now ? new Date(req.now) : undefined;
    const now =
      parsedNow && !Number.isNaN(parsedNow.getTime())
        ? parsedNow
        : (asOfDate ?? new Date());
    if (req.since === undefined && req.until === undefined) {
      req = { ...req, ...parseTimeWindow(req.query, now) };
    }
    const active = this.repo.list(req.userId, { status: "active" });
    const disputed = req.includeDisputed ? this.repo.list(req.userId, { status: "disputed" }) : [];
    let spreadPool: Memory[];
    let pool: Memory[];
    if (asOfDate) {
      const asOfMs = asOfDate.getTime();
      const superseded = this.repo.list(req.userId, { status: "superseded" });
      spreadPool = [...active, ...superseded].filter((m) => isTemporallyValidAt(m, asOfMs));
      pool = [...spreadPool, ...disputed.filter((m) => isTemporallyValidAt(m, asOfMs))];
    } else {
      const nowMs = now.getTime();
      spreadPool = active.filter((m) => isCurrentlyValid(m, nowMs));
      pool = [...spreadPool, ...disputed.filter((m) => isCurrentlyValid(m, nowMs))];
    }
    const eligible = pool.filter((m) => {
      if (req.types && !req.types.includes(m.type)) return false;
      if (req.tags && !req.tags.some((t) => m.tags.includes(t))) return false;
      // Temporal filters match when the fact was true (event time), not when
      // it was written — a backdated import must not answer "this week".
      // Numeric compare: observedAt is parseable but not guaranteed ISO-sortable.
      const et = Date.parse(eventTime(m));
      if (req.since && et < Date.parse(req.since)) return false;
      if (req.until && et > Date.parse(req.until)) return false;
      return true;
    });

    // Non-semantic embedder (hash): similarities would be noise. Skip the
    // query embed, contribute 0 to every vector term, and let candidacy come
    // from keyword search alone — FTS5 + importance/recency/confidence carry
    // the ranking.
    const semantic = this.embedder.semantic !== false;
    const [queryVec] = semantic ? await this.embedder.embed([req.query]) : [undefined];
    // ponytail: linear scan over all eligible vectors — fine at personal scale
    // (thousands); the B′ union below saves scoring work, not scan work. Swap
    // the vector side to a sqlite-vec index if retrieval latency ever matters.
    const vectors = semantic
      ? this.repo.getEmbeddingVectors(eligible.map((m) => m.id))
      : new Map<string, Float32Array>();
    // (clock hoisted above — recency and decay use the same `now` as the window)
    const sims = new Map<string, number>();
    for (const m of eligible) {
      const vec = vectors.get(m.id);
      // Dims mismatch = embedding from a different provider; similarity would be noise.
      sims.set(
        m.id,
        queryVec && vec && vec.length === queryVec.length ? cosineSimilarity(queryVec, vec) : 0,
      );
    }

    // B′ candidacy: (FTS keyword hits ∪ vector top-K) — a memory matching
    // neither is noise for this query; always-know facts are the digest's job.
    const keywordRanks = this.repo.searchKeyword(req.query);
    let candidates: Memory[];
    if (keywordRanks === null) {
      candidates = eligible; // FTS broken → legacy full scan, substring keyword below
    } else if (!semantic) {
      candidates = eligible.filter((m) => keywordRanks.has(m.id));
    } else {
      const K = Math.max(req.limit * 4, 40);
      const topK = new Set(
        [...eligible].sort((a, b) => sims.get(b.id)! - sims.get(a.id)!).slice(0, K).map((m) => m.id),
      );
      candidates = eligible.filter((m) => topK.has(m.id) || keywordRanks.has(m.id));
    }

    const scored = candidates.map((m) => {
      const { score, breakdown } = hybridScore({
        vectorSim: sims.get(m.id)!,
        keywordScore:
          keywordRanks === null ? keywordScore(req.query, m.content) : keywordRanks.get(m.id) ?? 0,
        importance: m.importance,
        confidence: m.confidence,
        recency: recencyBoost(m.createdAt, m.lastAccessedAt, now),
        decay: decayPenalty(ageDays(eventTime(m), now), m.decayHalfLifeDays, m.retention.mode),
        conflictPenalty: m.status === "disputed" ? 1 : 0,
        weights: this.weights,
      });
      return { memory: m, score, breakdown: breakdown as Record<string, number> };
    });

    // Rank-based group boost (ordinal, MemPalace-closet style): the tag group
    // whose best member scored highest is likely the query's topic — nudge its
    // members so weak siblings of a strong hit outrank unrelated stragglers.
    // Rank, not raw distances, so it's robust to score-scale drift. Inert when
    // there's only one group (a uniform shift would just distort minScore).
    const bestPerTag = new Map<string, number>();
    for (const s of scored) {
      for (const t of s.memory.tags) {
        if ((bestPerTag.get(t) ?? -Infinity) < s.score) bestPerTag.set(t, s.score);
      }
    }
    if (bestPerTag.size > 1) {
      const topTag = [...bestPerTag.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      for (const s of scored) {
        if (s.memory.tags.includes(topTag)) {
          s.score += GROUP_BOOST;
          s.breakdown = { ...s.breakdown, group: GROUP_BOOST };
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    // Abstention: below minScore is noise, not evidence — return nothing rather than weakly-related memories.
    const aboveMinScore =
      req.minScore !== undefined ? scored.filter((s) => s.score >= req.minScore!) : scored;
    const topScored = aboveMinScore.slice(0, req.limit);
    let top = topScored.map(({ memory: m, score, breakdown }) => toRetrieved(m, score, breakdown, req, now));

    if (top.length > 0 && top.length < req.limit) {
      const eligibleIds = new Set(eligible.map((m) => m.id));
      const extras = spreadActivation(topScored, spreadPool, eligibleIds, req, now);
      top = [...top, ...extras.slice(0, req.limit - top.length)];
    }
    if (req.rerank && this.llm && top.length > 1) {
      top = await rerankWithLlm(this.llm, req.query, top);
    }
    if (req.tokenBudget) top = packByTokenBudget(top, req.tokenBudget);
    this.repo.touchAccessed(top.map((m) => m.id));
    this.repo.addAudit("retrieve", JSON.stringify({
      query: req.query,
      returnedIds: top.map((m) => m.id),
      candidateCount: candidates.length,
      eligibleCount: eligible.length,
      // Tripwire for B′ union candidacy: how many eligible memories this query
      // never scored. If real recall misses show up, this tells us first.
      unionDropped: eligible.length - candidates.length,
      ...(keywordRanks === null ? { ftsFallback: true } : {}),
      latencyMs: Math.round(performance.now() - start),
      // Filters explain 0-candidate results; without them the log is unreadable.
      ...(req.types ? { types: req.types } : {}),
      ...(req.tags ? { tags: req.tags } : {}),
      ...(req.since ? { since: req.since } : {}),
      ...(req.until ? { until: req.until } : {}),
      ...(req.minScore !== undefined ? { minScore: req.minScore } : {}),
      ...(req.rerank ? { rerank: true } : {}),
    }));
    return {
      memories: top,
      stats: { candidateCount: candidates.length, latencyMs: Math.round(performance.now() - start) },
    };
  }
}

function isTemporallyValidAt(m: Memory, atMs: number): boolean {
  const startMs = Date.parse(m.validFrom ?? eventTime(m));
  if (!Number.isNaN(startMs) && startMs > atMs) return false;
  const endMs = m.validUntil ? Date.parse(m.validUntil) : NaN;
  if (!Number.isNaN(endMs) && endMs <= atMs) return false;
  return true;
}

function isCurrentlyValid(m: Memory, nowMs: number): boolean {
  if (m.validFrom) {
    const startMs = Date.parse(m.validFrom);
    if (!Number.isNaN(startMs) && startMs > nowMs) return false;
  }
  if (m.validUntil) {
    const endMs = Date.parse(m.validUntil);
    if (!Number.isNaN(endMs) && endMs <= nowMs) return false;
  }
  return true;
}

function spreadActivation(
  seeds: Array<{ memory: Memory; score: number }>,
  active: Memory[],
  eligibleIds: Set<string>,
  req: RetrieveRequest,
  now: Date,
): RetrievedMemory[] {
  const activeById = new Map(active.map((m) => [m.id, m]));
  const seedIds = new Set(seeds.map((s) => s.memory.id));
  const accumulated = new Map<string, { score: number; maxParentScore: number }>();
  let frontier = new Map<string, { memory: Memory; score: number }>(
    seeds.map((s) => [s.memory.id, { memory: s.memory, score: s.score }]),
  );

  for (let hop = 0; hop < MAX_SPREAD_HOPS && frontier.size > 0; hop++) {
    const touched = new Set<string>();
    for (const [sourceId, { memory: source, score: sourceScore }] of frontier) {
      const neighborIds = new Set<string>();
      for (const l of source.links) {
        if (SPREAD_RELS.has(l.rel) && l.targetId !== sourceId && activeById.has(l.targetId)) {
          neighborIds.add(l.targetId);
        }
      }
      const degree = neighborIds.size;
      if (degree === 0) continue;
      const propagated = (sourceScore * SPREAD_DECAY) / (1 + Math.log2(degree));
      for (const targetId of neighborIds) {
        if (seedIds.has(targetId)) continue;
        const prev = accumulated.get(targetId);
        const maxParentScore = Math.max(prev?.maxParentScore ?? 0, sourceScore);
        const nextScore = Math.min(
          maxParentScore * CONVERGENCE_CAP_RATIO,
          (prev?.score ?? 0) + propagated,
        );
        accumulated.set(targetId, { score: nextScore, maxParentScore });
        touched.add(targetId);
      }
    }
    const nextFrontier = new Map<string, { memory: Memory; score: number }>();
    for (const targetId of touched) {
      const memory = activeById.get(targetId);
      const entry = accumulated.get(targetId);
      if (memory && entry) nextFrontier.set(targetId, { memory, score: entry.score });
    }
    frontier = nextFrontier;
  }

  const extras: RetrievedMemory[] = [];
  for (const [id, { score }] of accumulated) {
    if (!eligibleIds.has(id)) continue;
    if (req.minScore !== undefined && score < req.minScore) continue;
    const neighbor = activeById.get(id);
    if (!neighbor) continue;
    extras.push(toRetrieved(neighbor, score, { link: score }, req, now));
  }
  extras.sort((a, b) => b.score - a.score);
  return extras;
}

/** LLM rerank of the final hit list, 1-based index reply ("3,1,2"). Any parse
 *  failure, partial ranking, or LLM error falls back to hybrid order — rerank
 *  must never break or truncate retrieval. */
async function rerankWithLlm(
  llm: LlmClient,
  query: string,
  items: RetrievedMemory[],
): Promise<RetrievedMemory[]> {
  try {
    const list = items.map((m, i) => `${i + 1}. ${m.content}`).join("\n");
    const raw = await llm.complete(
      "You rerank memory search results. Reply with only the item numbers, most relevant to the query first, comma-separated. Example: 3,1,2",
      `Query: ${query}\n\nResults:\n${list}`,
    );
    const idx = [...new Set((raw.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= items.length))];
    if (idx.length !== items.length) return items;
    return idx.map((n) => items[n - 1]!);
  } catch {
    return items;
  }
}

/** Legacy substring keyword score — fallback only, used when the FTS index is unavailable. */
function keywordScore(query: string, content: string): number {
  const c = content.toLowerCase();
  const tokens = query.toLowerCase().split(/\W+/).filter((t) => t.length > 2);
  if (tokens.length === 0) return 0;
  return tokens.filter((t) => c.includes(t)).length / tokens.length;
}

function toRetrieved(
  m: Memory,
  score: number,
  breakdown: Record<string, number>,
  req: RetrieveRequest,
  now: Date,
): RetrievedMemory {
  const conflicts = m.links.filter((l) => l.rel === "contradicts").map((l) => l.targetId);
  const qualifier = qualifierFor(m, now);
  return {
    id: m.id,
    type: m.type,
    content: m.content,
    score,
    scoreBreakdown: breakdown,
    status: m.status,
    // Without the timestamp the consuming LLM cannot answer "when did I tell
    // you X" — it sees facts but not their age.
    createdAt: m.createdAt,
    ...(req.includeEvidence ? { evidence: m.sourceRefs } : {}),
    ...(conflicts.length > 0 ? { conflictsWith: conflicts } : {}),
    ...(qualifier ? { qualifier } : {}),
  };
}

/** Human-readable trust hints for the consuming LLM; undefined when fresh + confident. */
export function qualifierFor(m: Memory, now: Date): string | undefined {
  const parts: string[] = [];
  const days = ageDays(m.createdAt, now);
  if (days > 90) parts.push(`stored ${Math.round(days / 30)} months ago — may be outdated`);
  if (m.status === "disputed") parts.push("disputed by a conflicting memory");
  if (m.confidence < 0.5) parts.push("low confidence");
  return parts.length > 0 ? parts.join("; ") : undefined;
}
