const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "private key", pattern: /-----BEGIN (?:OPENSSH |RSA |EC |PGP )?PRIVATE KEY-----/i },
  { name: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "OpenAI-style secret", pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "Bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}={0,2}/i },
  {
    name: "credential assignment",
    pattern: /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)\s*[:=]\s*["']?[^\s"']{10,}/i,
  },
];

export interface SecretCheck {
  safe: boolean;
  reason?: string;
}

export function checkForSecrets(value: string): SecretCheck {
  for (const item of SECRET_PATTERNS) {
    if (item.pattern.test(value)) return { safe: false, reason: item.name };
  }
  return { safe: true };
}

export function cleanMarkdown(value: string): string {
  return value
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
}

export function safeSlug(value: string, fallback = "default"): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  return slug || fallback;
}
