import { explicitRememberText, looksLikeStandingRule, MAX_AUTO_CAPTURE_CHARS } from "./rules.js";
import type { MemoryType } from "./types.js";

export interface LearnedEntry {
  type: MemoryType;
  title: string;
  content: string;
  tags: string[];
  importance: number;
}

const QUESTION_START = /^(?:why|how|what|when|where|who|which|can|could|would|should|do|does|did|is|are|was|were|will|have|has)\b/i;
const TRANSIENT = /\b(?:temporar(?:y|ily)|right now|for now|at the moment|today only|just this once)\b/i;

const PREFERENCE = /\b(?:i|we)\s+(?:prefer|like|usually|normally)\b|\bprefer\b.+\binstead of\b/i;
const DECISION = /\b(?:we|i)\s+(?:decided|chose|agreed|settled on)\b|\b(?:let'?s|we'?ll|we will|going forward)\s+(?:use|keep|stick with)\b/i;
const FACT = /\b(?:note that|fyi|for your info(?:rmation)?|good to know|keep in mind|this (?:project|repo|repository|app|codebase|service|api) (?:uses|is|runs|is built|has)|we use|our (?:stack|project|app|api|backend|frontend|database|service) (?:is|uses|runs))\b/i;
const PROJECT_SIGNAL = /\b(?:this (?:project|repo|repository|codebase|app|service|api)|in this repo|in this project|our (?:stack|project|app|api|backend|frontend|database|service))\b/i;

export function extractLearnings(text: string): LearnedEntry[] {
  const explicit = explicitRememberText(text);
  const trimmed = (explicit ?? text).trim();
  if (!trimmed) return [];
  if (!explicit && (trimmed.length > MAX_AUTO_CAPTURE_CHARS || looksLikeStandingRule(trimmed))) return [];

  const sentences = trimmed
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\n+|(?<=[.!?])\s+/)
    .map((sentence) => sentence.replace(/\s+/g, " ").trim())
    .filter((sentence) => sentence.length >= 12 && sentence.length <= 500);

  const learned: LearnedEntry[] = [];
  const seen = new Set<string>();
  for (const sentence of sentences) {
    if (learned.length >= 2) break;
    if (QUESTION_START.test(sentence) || /\?\s*$/.test(sentence) || TRANSIENT.test(sentence)) continue;
    const type: MemoryType | undefined = PREFERENCE.test(sentence)
      ? "preference"
      : DECISION.test(sentence)
        ? "decision"
        : FACT.test(sentence)
          ? "fact"
          : undefined;
    if (!type) continue;
    const content = sentence.slice(0, 400);
    const normalized = content.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const title = content.length > 100 ? `${content.slice(0, 99).trimEnd()}…` : content;
    learned.push({
      type,
      title,
      content,
      tags: ["auto-learn", type],
      importance: type === "fact" ? 3 : 4,
    });
  }
  return learned;
}

export function isProjectScopedLearning(text: string): boolean {
  return PROJECT_SIGNAL.test(text);
}
