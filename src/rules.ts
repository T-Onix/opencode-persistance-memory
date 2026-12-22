import type { MemoryType } from "./types.js";

const RULE_TYPES = new Set<MemoryType>(["rule", "correction", "failure"]);

export function isRuleType(type: MemoryType): boolean {
  return RULE_TYPES.has(type);
}

const STRONG_ANYWHERE = /\b(remember (?:this|that|to)|never ever|don'?t ever|do not ever|from now on|i told you|make sure you (?:always|never))\b/i;
const SENTENCE_START = /(?:^|[.!?\n]\s*)(?:please\s+)?(?:never\b|always\b|don'?t\b|do not\b|stop\s+\w+ing\b)/i;

export function looksLikeStandingRule(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (STRONG_ANYWHERE.test(trimmed)) return true;
  if (/^\s*never\s*mind\b/i.test(trimmed)) return false;
  if (/\?\s*$/.test(trimmed)) return false;
  return SENTENCE_START.test(trimmed);
}

export interface CapturedRule {
  type: MemoryType;
  title: string;
  content: string;
}

export function captureRuleFromPrompt(text: string): CapturedRule | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 8 || !looksLikeStandingRule(trimmed)) return undefined;
  const content = trimmed.slice(0, 1500);
  const correction = /\b(again|i told you|remember this|not to)\b/i.test(trimmed) || /^\s*(?:don'?t|do not|stop)\b/i.test(trimmed);
  const title = content.split("\n", 1)[0]!.replace(/\s+/g, " ").slice(0, 120) || "User rule";
  return { type: correction ? "correction" : "rule", title, content };
}
