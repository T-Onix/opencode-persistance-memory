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
  createdAt: string;
  updatedAt: string;
}

export interface MemoryDocument {
  heading: string;
  manual: string;
  entries: MemoryEntry[];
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
}

export interface SearchOptions {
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
  bytes: number;
  scopes: Record<MemoryScope, number>;
  agents: Array<{ name: string; entries: number }>;
  projects: number;
  types: Array<{ type: MemoryType; count: number }>;
}
