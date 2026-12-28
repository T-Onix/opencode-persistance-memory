export const MEMORY_TYPES = [
  "preference",
  "rule",
  "correction",
  "lesson",
  "failure",
  "workflow",
  "fact",
  "decision",
] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];
export const MEMORY_STATUSES = ["active", "pending", "rejected"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export type MemoryScope = "agent" | "shared" | "project" | "project_shared";
export type MemoryConfidence = "explicit" | "verified" | "inferred";
export type MemorySource = "user_direct" | "user_correction" | "agent_verified" | "project_observation";

export interface MemoryEntry {
  id: string;
  title: string;
  content: string;
  type: MemoryType;
  tags: string[];
  importance: number;
  confidence: MemoryConfidence;
  source: MemorySource;
  pinned: boolean;
  /** Missing status in an existing file means "active". */
  status: MemoryStatus;
  /** Temporary entries: absolute expiry time (ISO). Missing means durable. */
  expiresAt?: string;
  /** Temporary entries live until the session that created them goes idle. */
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryDocument {
  heading: string;
  manual: string;
  entries: MemoryEntry[];
  /** Malformed managed blocks kept verbatim so rewrites never lose them. */
  orphans: string[];
}

export interface EntryFilter {
  type?: MemoryType;
  /** All listed tags must be present. */
  tags?: string[];
}

export interface MemoryContext {
  agentId: string;
  projectRoot?: string;
  /** Stable OpenCode Project.ID; lets worktrees share project memory. */
  projectId?: string;
}

export interface StoreConfig {
  rootDir: string;
  maxFileBytes?: number;
  maxHistoryBytes?: number;
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

export interface AddMemoryInput {
  scope: MemoryScope;
  type: MemoryType;
  title?: string;
  content: string;
  tags?: string[];
  importance?: number;
  confidence?: MemoryConfidence;
  source?: MemorySource;
  pinned?: boolean;
  status?: MemoryStatus;
  /** Makes the memory temporary: a duration ("30m", "2h", "1d") or "session". */
  ttl?: string;
  sessionId?: string;
}

export interface SearchOptions extends EntryFilter {
  scope?: "current" | MemoryScope | "all";
  query: string;
  limit?: number;
}

export interface LocatedEntry {
  entry: MemoryEntry;
  scope: MemoryScope;
  filePath: string;
  projectRoot?: string;
}

export interface MemorySnapshot {
  /** All standing rules, corrections and failures, highest priority first, full text. */
  rules: string;
  /** Active temporary memories with expiry markers. */
  temporary: string;
  sharedUser: string;
  sharedRules: string;
  sharedFacts: string;
  agentUser: string;
  agentRules: string;
  agentFacts: string;
  projectFacts: string;
  projectSharedFacts: string;
  /** Entries that did not fit the snapshot budget. */
  omitted: number;
}

export interface MemoryOverview {
  rootDir: string;
  entries: number;
  pending: number;
  temporary: number;
  bytes: number;
  scopes: Record<MemoryScope, number>;
  agents: Array<{ name: string; entries: number }>;
  projects: number;
  types: Array<{ type: MemoryType; count: number }>;
}
