import type { EmbeddingProvider } from "./index.js";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have",
  "he", "in", "is", "it", "its", "of", "on", "or", "she", "that", "the", "their",
  "they", "this", "to", "was", "were", "will", "with", "you", "your", "via",
  "about", "into", "over", "under", "what", "when", "where", "which", "who", "how",
]);

function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

function fnv1a32(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export class NgramEmbeddingProvider implements EmbeddingProvider {
  readonly model = "ngram-embed-v1";
  readonly semantic = true;
  private readonly dims: number;

  constructor(dims = 256) {
    if (!Number.isInteger(dims) || dims <= 0) {
      throw new Error(`dims must be a positive integer, got ${dims}`);
    }
    this.dims = dims;
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.embedOne(text));
  }

  private embedOne(text: string): number[] {
    const tokens = tokenize(text);
    const features = new Map<string, { tf: number; weight: number }>();
    const add = (key: string, weight: number) => {
      const existing = features.get(key);
      if (existing) {
        existing.tf += 1;
      } else {
        features.set(key, { tf: 1, weight });
      }
    };

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      const isStop = STOPWORDS.has(tok);
      add(`u:${tok}`, isStop ? 0.2 : 1.0);
      if (tok.length >= 5) {
        add(`p4:${tok.slice(0, 4)}`, isStop ? 0.14 : 0.7);
        add(`p5:${tok.slice(0, 5)}`, isStop ? 0.14 : 0.7);
      }
      if (i + 1 < tokens.length) {
        add(`b:${tok}_${tokens[i + 1]!}`, 0.8);
      }
      const bounded = `^${tok}$`;
      const charWeight = isStop ? 0.1 : 0.5;
      for (let j = 0; j + 3 <= bounded.length; j++) {
        add(`c3:${bounded.slice(j, j + 3)}`, charWeight);
      }
      for (let j = 0; j + 4 <= bounded.length; j++) {
        add(`c4:${bounded.slice(j, j + 4)}`, charWeight);
      }
    }

    const vec = new Array<number>(this.dims).fill(0);
    for (const [feature, { tf, weight }] of features) {
      const bucket = fnv1a32(feature, 0x811c9dc5) % this.dims;
      const signHash = fnv1a32(feature, 0x9e3779b9);
      const sign = (signHash & 1) === 0 ? 1 : -1;
      vec[bucket]! += sign * weight * (1 + Math.log(tf));
    }

    let normSq = 0;
    for (let i = 0; i < vec.length; i++) {
      const v = vec[i]!;
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (let i = 0; i < vec.length; i++) {
        vec[i] = vec[i]! / norm;
      }
    }
    return vec;
  }
}
