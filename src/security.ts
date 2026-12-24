const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "private key", pattern: /-----BEGIN (?:OPENSSH |RSA |EC |PGP )?PRIVATE KEY-----/i },
  { name: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "OpenAI-style secret", pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "Bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}={0,2}/i },
  { name: "JWT token", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { name: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Stripe key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: "npm token", pattern: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { name: "GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { name: "PyPI token", pattern: /\bpypi-[A-Za-z0-9_-]{20,}\b/ },
  { name: "URL credentials", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]{4,}@/i },
  {
    name: "credential assignment",
    pattern: /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret)\s*[:=]\s*["']?[^\s"']{10,}/i,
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
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
}

export function singleLine(value: string): string {
  return cleanMarkdown(value).replace(/\s+/g, " ").trim();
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
