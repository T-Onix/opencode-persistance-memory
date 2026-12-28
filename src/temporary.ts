export const DEFAULT_TEMP_TTL_MS = 60 * 60 * 1000;
export const MAX_TEMP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export type Ttl = { kind: "session" } | { kind: "duration"; ms: number };

export function parseTtl(value: string | undefined): Ttl | undefined {
  const raw = value?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "session" || raw === "task") return { kind: "session" };
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/);
  if (!match) return undefined;
  const ms = Math.round(Number(match[1]) * UNIT_MS[match[2]!]!);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return { kind: "duration", ms: Math.min(ms, MAX_TEMP_TTL_MS) };
}

export function isTemporaryEntry(entry: { expiresAt?: string; sessionId?: string }): boolean {
  return !!entry.expiresAt || !!entry.sessionId;
}

export function isExpiredEntry(entry: { expiresAt?: string }, now = Date.now()): boolean {
  if (!entry.expiresAt) return false;
  const expires = Date.parse(entry.expiresAt);
  return Number.isFinite(expires) && expires <= now;
}

export function formatExpiry(expiresAt: string, now = Date.now()): string {
  const remaining = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return "expired";
  if (remaining < 60_000) return `${Math.max(1, Math.ceil(remaining / 1_000))}s`;
  if (remaining < 3_600_000) return `${Math.max(1, Math.ceil(remaining / 60_000))}m`;
  if (remaining < 172_800_000) return `${Math.max(1, Math.ceil(remaining / 3_600_000))}h`;
  return `${Math.max(1, Math.ceil(remaining / 86_400_000))}d`;
}

export interface TempRequest {
  content: string;
  ttl?: string;
  sessionScoped: boolean;
  title?: string;
}

const TEMP_COMMAND = /^!temp(?:\s+([^\s:]+))?(?:\s*:\s*|\s+)([\s\S]+)$/i;
const TEMP_NATURAL = [
  /^(?:please\s+)?(?:save|store|keep|remember|note)\s+(?:this|that)\s+(?:for\s+|as\s+|in\s+)?temp(?:orary)?(?:\s+memory)?(?:\s+for\s+(?:this\s+)?(task|session))?\s*[:,\-]?\s*([\s\S]+)$/i,
  /^(?:please\s+)?(?:save|store|remember|note)\s+(?:this|that)\s+temporarily(?:\s+for\s+(?:this\s+)?(task|session))?\s*[:,\-]?\s*([\s\S]+)$/i,
  /^temporarily\s+(?:remember|save|store|note)\s*(?:for\s+(?:this\s+)?(task|session))?\s*[:,\-]?\s*([\s\S]+)$/i,
  /^temp(?:orary)?\s+memory\s*[:,\-]\s*([\s\S]+)$/i,
];
const SESSION_HINT = /\b(?:for|until|during)\s+(?:this|the current)\s+(?:task|session|turn)\b|\buntil (?:this )?(?:task|session) (?:ends?|finishes)\b/i;

export function extractTempRequest(text: string): TempRequest | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const bang = trimmed.match(TEMP_COMMAND);
  if (bang) {
    const first = bang[1];
    const rest = bang[2]?.trim() ?? "";
    const parsed = first ? parseTtl(first) : undefined;
    const ttl = parsed ? first!.toLowerCase() : undefined;
    const content = ttl ? rest : [first, rest].filter(Boolean).join(" ").trim();
    if (!content) return undefined;
    const sessionScoped = parsed?.kind === "session" || SESSION_HINT.test(content);
    return buildTempRequest(content, 1_500, { ...(ttl ? { ttl } : {}), sessionScoped });
  }

  for (const pattern of TEMP_NATURAL) {
    const match = trimmed.match(pattern);
    if (!match) continue;
    const groups = match.slice(1);
    const content = groups[groups.length - 1]?.trim() ?? "";
    if (!content) return undefined;
    const scopeHint = groups.slice(0, -1).find(Boolean);
    const sessionScoped = !!scopeHint || SESSION_HINT.test(content);
    return buildTempRequest(content, 400, { sessionScoped });
  }
  return undefined;
}

function buildTempRequest(content: string, maxChars: number, extra: { ttl?: string; sessionScoped: boolean }): TempRequest | undefined {
  const clean = content.replace(/\s+/g, " ").trim().slice(0, maxChars);
  if (!clean) return undefined;
  const title = clean.length > 100 ? `${clean.slice(0, 99).trimEnd()}…` : clean;
  return {
    content: clean,
    title,
    sessionScoped: extra.sessionScoped,
    ...(extra.ttl ? { ttl: extra.ttl } : {}),
  };
}
