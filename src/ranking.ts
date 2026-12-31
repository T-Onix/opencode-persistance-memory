import type { MemoryEntry } from "./types.js";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has", "have",
  "how", "i", "in", "is", "it", "its", "of", "on", "or", "that", "the", "their", "them",
  "there", "this", "to", "was", "we", "were", "what", "when", "where", "which", "who", "will",
  "with", "you", "your", "do", "dont", "not", "should", "would", "could", "can", "use", "using",
]);

export function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .map(stem)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

function stem(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

interface EntryIndex {
  title: Set<string>;
  content: Set<string>;
  tags: Set<string>;
  phrase: string;
}

const entryIndexCache = new WeakMap<MemoryEntry, EntryIndex>();

function indexEntry(entry: MemoryEntry): EntryIndex {
  let index = entryIndexCache.get(entry);
  if (!index) {
    index = {
      title: new Set(tokenize(entry.title)),
      content: new Set(tokenize(entry.content)),
      tags: new Set(entry.tags.flatMap(tokenize)),
      phrase: normalizePhrase(`${entry.title} ${entry.tags.join(" ")} ${entry.content}`),
    };
    entryIndexCache.set(entry, index);
  }
  return index;
}

export interface PreparedQuery {
  tokens: string[];
  phrase: string;
}

export function prepareQuery(query: string): PreparedQuery {
  return { tokens: [...new Set(tokenize(query))], phrase: normalizePhrase(query) };
}

export function scoreMemory(entry: MemoryEntry, query: string, now = Date.now()): number {
  return scorePreparedMemory(entry, prepareQuery(query), now);
}

export function scorePreparedMemory(entry: MemoryEntry, query: PreparedQuery, now = Date.now()): number {
  if (query.tokens.length === 0) return 0;

  const { title, content, tags, phrase: entryPhrase } = indexEntry(entry);
  let hits = 0;
  let titleHits = 0;
  let tagHits = 0;

  for (const token of query.tokens) {
    if (title.has(token)) {
      hits += 1;
      titleHits += 1;
    } else if (tags.has(token)) {
      hits += 1;
      tagHits += 1;
    } else if (content.has(token)) {
      hits += 1;
    }
  }

  if (hits === 0) return 0;
  const coverage = hits / query.tokens.length;
  const titleBoost = titleHits / Math.max(1, query.tokens.length);
  const tagBoost = tagHits / Math.max(1, query.tokens.length);
  const parsed = Date.parse(entry.updatedAt);
  const ageDays = Number.isFinite(parsed) ? Math.max(0, (now - parsed) / 86_400_000) : 0;
  const recency = Number.isFinite(parsed) ? 1 / (1 + ageDays / 180) : 0;
  const importance = Math.max(1, Math.min(5, entry.importance)) / 5;
  const confidence = entry.confidence === "explicit" ? 1 : entry.confidence === "verified" ? 0.9 : 0.65;
  const phrase = query.phrase;
  const phraseBoost = phrase && phrase.includes(" ") && query.tokens.length >= 2 &&
    entryPhrase.includes(phrase) ? 0.08 : 0;

  return Math.min(
    1,
    coverage * 0.55 + titleBoost * 0.18 + tagBoost * 0.08 + importance * 0.09 + confidence * 0.06 + recency * 0.04 + phraseBoost,
  );
}

function normalizePhrase(value: string): string {
  return value.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
}

export function tokenSet(value: string): Set<string> {
  return new Set(tokenize(value));
}

export function similaritySets(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

export function similarity(left: string, right: string): number {
  return similaritySets(tokenSet(left), tokenSet(right));
}

export function similarityToEntry(entry: MemoryEntry, contentTokens: Set<string>): number {
  return similaritySets(indexEntry(entry).content, contentTokens);
}
