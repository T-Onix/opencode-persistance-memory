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

export function scoreMemory(entry: MemoryEntry, query: string, now = Date.now()): number {
  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0) return 0;

  const title = new Set(tokenize(entry.title));
  const content = new Set(tokenize(entry.content));
  const tags = new Set(entry.tags.flatMap(tokenize));
  let hits = 0;
  let titleHits = 0;
  let tagHits = 0;

  for (const token of queryTokens) {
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
  const coverage = hits / queryTokens.length;
  const titleBoost = titleHits / Math.max(1, queryTokens.length);
  const tagBoost = tagHits / Math.max(1, queryTokens.length);
  const ageDays = Math.max(0, (now - Date.parse(entry.updatedAt)) / 86_400_000);
  const recency = 1 / (1 + ageDays / 180);
  const importance = Math.max(1, Math.min(5, entry.importance)) / 5;
  const confidence = entry.confidence === "explicit" ? 1 : entry.confidence === "verified" ? 0.9 : 0.65;

  return Math.min(
    1,
    coverage * 0.55 + titleBoost * 0.18 + tagBoost * 0.08 + importance * 0.09 + confidence * 0.06 + recency * 0.04,
  );
}

export function similarity(left: string, right: string): number {
  const a = new Set(tokenize(left));
  const b = new Set(tokenize(right));
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}
