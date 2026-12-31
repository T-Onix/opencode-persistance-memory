import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { cleanMarkdown, checkForSecrets, safeSlug, singleLine } from "./security.js";
import { prepareQuery, scorePreparedMemory, similarityToEntry, tokenSet } from "./ranking.js";
import { isRuleType } from "./rules.js";
import { formatExpiry, isExpiredEntry, isTemporaryEntry, parseTtl } from "./temporary.js";
import { MEMORY_STATUSES } from "./types.js";
import type {
  AddMemoryInput,
  EntryFilter,
  LocatedEntry,
  MemoryConfidence,
  MemoryContext,
  MemoryDocument,
  MemoryEntry,
  MemoryOverview,
  MemoryScope,
  MemorySnapshot,
  MemorySource,
  MemoryStatus,
  MemoryType,
  SearchOptions,
  StoreConfig,
} from "./types.js";

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_HISTORY_BYTES = 256 * 1024;
const ENTRY_OPEN = "<!-- OPM:ENTRY ";
const ENTRY_CLOSE = "<!-- OPM:END -->";
const USER_TYPES = new Set<MemoryType>(["preference"]);
const RULE_TYPES = new Set<MemoryType>(["rule", "correction", "failure"]);
const STATUS_SET = new Set<string>(MEMORY_STATUSES);
const entrySafetyCache = new WeakMap<MemoryEntry, boolean>();

interface CachedDocument {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  document: MemoryDocument;
}

interface FileTarget {
  scope: MemoryScope;
  kind: "user" | "standing" | "memory";
  filePath: string;
  projectRoot?: string;
}

interface ParsedMetadata {
  id: string;
  title: string;
  type: MemoryType;
  tags: string[];
  importance: number;
  confidence: MemoryConfidence;
  source: MemorySource;
  pinned: boolean;
  status?: MemoryStatus;
  expiresAt?: string;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AddMemoryResult {
  entry: MemoryEntry;
  created: boolean;
  duplicateOf?: string;
  scope: MemoryScope;
}

export interface SearchResult extends LocatedEntry {
  score: number;
}

export interface UpdateMemoryInput {
  id: string;
  scope?: MemoryScope | "current" | "all";
  title?: string;
  content?: string;
  type?: MemoryType;
  tags?: string[];
  importance?: number;
  confidence?: MemoryConfidence;
  source?: MemorySource;
  pinned?: boolean;
  status?: MemoryStatus;
  reason?: string;
}

export interface ForgetResult {
  removed: number;
  ids: string[];
}

export interface SweptEntry {
  id: string;
  title: string;
  scope: MemoryScope;
  reason: string;
}

export interface SweepOptions {
  now?: number;
  sessionId?: string;
}

export class MemoryStore {
  readonly rootDir: string;
  private readonly maxFileBytes: number;
  private readonly maxHistoryBytes: number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly documentCache = new Map<string, CachedDocument>();
  private readonly ensuredDirs = new Set<string>();

  constructor(config: StoreConfig) {
    this.rootDir = path.resolve(config.rootDir);
    this.maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxHistoryBytes = config.maxHistoryBytes ?? DEFAULT_MAX_HISTORY_BYTES;
    this.lockTimeoutMs = config.lockTimeoutMs ?? 5_000;
    this.staleLockMs = config.staleLockMs ?? 30_000;
  }

  static defaultRoot(): string {
    const xdg = process.env.XDG_DATA_HOME?.trim();
    const base = xdg ? path.resolve(xdg) : path.join(homedir(), ".local", "share");
    return path.join(base, "opencode-persistance-memory");
  }

  async initialize(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await chmod(this.rootDir, 0o700).catch(() => undefined);
    const dirs = ["shared", "agents", "projects", "archive"];
    await Promise.all(dirs.map(async (dir) => {
      const directory = path.join(this.rootDir, dir);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700).catch(() => undefined);
    }));
  }

  async add(context: MemoryContext, input: AddMemoryInput): Promise<AddMemoryResult> {
    const content = cleanMarkdown(input.content);
    if (!content) throw new Error("Memory content cannot be empty.");
    if (content.length > 8_000) throw new Error("Memory content is too long (maximum 8,000 characters).");

    const safety = checkForSecrets([input.title ?? "", ...(input.tags ?? []), content].join("\n"));
    if (!safety.safe) throw new Error(`Memory was not saved because it appears to contain a ${safety.reason}. Remove the secret and retry.`);

    const target = this.targetFor(context, input.scope, input.type);

    const nowMs = Date.now();
    let expiresAt: string | undefined;
    let sessionId: string | undefined;
    if (input.ttl !== undefined) {
      const ttl = parseTtl(input.ttl);
      if (!ttl) throw new Error(`Invalid ttl "${input.ttl}". Use a duration like 30m, 2h, 1d, or "session".`);
      if (ttl.kind === "session") {
        if (!input.sessionId) throw new Error("Session-scoped temporary memory requires an active session.");
        sessionId = input.sessionId;
      } else {
        expiresAt = new Date(nowMs + ttl.ms).toISOString();
      }
    }

    const outcome = await this.withLock(target.filePath, async () => {
      const document = await this.readDocument(target.filePath, this.headingFor(target, context));
      const purged = purgeExpiredEntries(document, nowMs);
      const normalized = normalizeForDuplicate(content);
      const duplicate = document.entries.find((entry) =>
        entry.status !== "rejected" && entry.type === input.type && normalizeForDuplicate(entry.content) === normalized,
      );
      if (duplicate) {
        if (purged.length) await this.writeDocument(target.filePath, document);
        return { result: { entry: duplicate, created: false, duplicateOf: duplicate.id, scope: input.scope } as AddMemoryResult, purged };
      }

      const contentTokens = tokenSet(content);
      const nearDuplicate = document.entries.find((entry) =>
        entry.status !== "rejected" && entry.type === input.type && similarityToEntry(entry, contentTokens) >= 0.94,
      );
      if (nearDuplicate) {
        if (purged.length) await this.writeDocument(target.filePath, document);
        return { result: { entry: nearDuplicate, created: false, duplicateOf: nearDuplicate.id, scope: input.scope } as AddMemoryResult, purged };
      }

      const now = new Date(nowMs).toISOString();
      const entry: MemoryEntry = {
        id: `mem_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        title: singleLine(input.title ?? firstLine(content)).slice(0, 120) || "Untitled memory",
        content,
        type: input.type,
        tags: uniqueStrings(input.tags ?? []),
        importance: clampInteger(input.importance ?? 3, 1, 5),
        confidence: input.confidence ?? (input.source === "user_direct" || input.source === "user_correction" ? "explicit" : "inferred"),
        source: input.source ?? "agent_verified",
        pinned: input.pinned ?? false,
        status: input.status ?? "active",
        ...(expiresAt ? { expiresAt } : {}),
        ...(sessionId ? { sessionId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      document.entries.push(entry);
      await this.writeDocument(target.filePath, document);
      return { result: { entry, created: true, scope: input.scope } as AddMemoryResult, purged };
    });

    for (const entry of outcome.purged) {
      await this.appendHistory({
        action: "expire",
        id: entry.id,
        title: entry.title,
        reason: "Expired temporary memory",
        content: entry.content,
      });
    }
    return outcome.result;
  }

  async search(context: MemoryContext, options: SearchOptions): Promise<SearchResult[]> {
    const targets = this.targetsForSearch(context, options.scope ?? "current");
    const documents = await Promise.all(targets.map(async (target) => ({
      target,
      document: await this.safeReadDocument(target.filePath, this.headingFor(target, context)),
    })));
    const entries: SearchResult[] = [];
    const query = prepareQuery(options.query);

    for (const { target, document } of documents) {
      for (const entry of document.entries) {
        if (!isVisibleEntry(entry) || !matchesFilter(entry, options)) continue;
        const score = scorePreparedMemory(entry, query);
        if (score > 0) entries.push({ entry, scope: target.scope, filePath: target.filePath, ...(target.projectRoot ? { projectRoot: target.projectRoot } : {}), score });
      }
      if (document.manual.trim() && checkForSecrets(document.manual).safe) {
        const manualEntry = this.manualAsEntry(document.manual, target);
        if (!matchesFilter(manualEntry, options)) continue;
        const score = scorePreparedMemory(manualEntry, query);
        if (score > 0) entries.push({ entry: manualEntry, scope: target.scope, filePath: target.filePath, ...(target.projectRoot ? { projectRoot: target.projectRoot } : {}), score });
      }
    }

    return entries
      .sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned) || b.score - a.score || timestamp(b.entry.updatedAt) - timestamp(a.entry.updatedAt))
      .slice(0, clampInteger(options.limit ?? 6, 1, 20));
  }

  async read(context: MemoryContext, id: string, scope: SearchOptions["scope"] = "current"): Promise<LocatedEntry | undefined> {
    for (const target of this.targetsForSearch(context, scope ?? "current")) {
      const document = await this.safeReadDocument(target.filePath, this.headingFor(target, context));
      const entry = document.entries.find((candidate) => candidate.id === id && isVisibleEntry(candidate));
      if (entry) {
        return {
          entry,
          scope: target.scope,
          filePath: target.filePath,
          ...(target.projectRoot ? { projectRoot: target.projectRoot } : {}),
        };
      }
      if (id === "manual-notes" && document.manual.trim() && checkForSecrets(document.manual).safe) {
        return {
          entry: this.manualAsEntry(document.manual, target),
          scope: target.scope,
          filePath: target.filePath,
          ...(target.projectRoot ? { projectRoot: target.projectRoot } : {}),
        };
      }
    }
    return undefined;
  }

  async list(context: MemoryContext, scope: SearchOptions["scope"] = "current", limit = 30, filter?: EntryFilter): Promise<LocatedEntry[]> {
    const targets = this.targetsForSearch(context, scope ?? "current");
    const all: LocatedEntry[] = [];
    for (const target of targets) {
      const document = await this.safeReadDocument(target.filePath, this.headingFor(target, context));
      for (const entry of document.entries) {
        if (isVisibleEntry(entry) && matchesFilter(entry, filter)) {
          all.push({ entry, scope: target.scope, filePath: target.filePath, ...(target.projectRoot ? { projectRoot: target.projectRoot } : {}) });
        }
      }
      if (document.manual.trim() && checkForSecrets(document.manual).safe) {
        const manualEntry = this.manualAsEntry(document.manual, target);
        if (matchesFilter(manualEntry, filter)) {
          all.push({ entry: manualEntry, scope: target.scope, filePath: target.filePath, ...(target.projectRoot ? { projectRoot: target.projectRoot } : {}) });
        }
      }
    }
    return all
      .sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned) || b.entry.importance - a.entry.importance || timestamp(b.entry.updatedAt) - timestamp(a.entry.updatedAt))
      .slice(0, clampInteger(limit, 1, 100));
  }

  async update(context: MemoryContext, input: UpdateMemoryInput): Promise<LocatedEntry> {
    const candidates = this.targetsForSearch(context, input.scope ?? "current");
    for (const source of candidates) {
      const initial = await this.readDocument(source.filePath, this.headingFor(source, context));
      const initialEntry = initial.entries.find((entry) => entry.id === input.id);
      if (!initialEntry) continue;

      const destination = input.type ? this.targetFor(context, source.scope, input.type) : source;
      const outcome = await this.withLocks([source.filePath, destination.filePath], async () => {
        const sourceDocument = await this.readDocument(source.filePath, this.headingFor(source, context));
        const sourceIndex = sourceDocument.entries.findIndex((entry) => entry.id === input.id);
        if (sourceIndex < 0) return undefined;

        const previous = sourceDocument.entries[sourceIndex]!;
        const content = input.content === undefined ? previous.content : cleanMarkdown(input.content);
        if (!content) throw new Error("Updated memory content cannot be empty.");
        if (content.length > 8_000) throw new Error("Updated memory content is too long (maximum 8,000 characters).");
        const safety = checkForSecrets([input.title ?? previous.title, ...(input.tags ?? previous.tags), content, input.reason ?? ""].join("\n"));
        if (!safety.safe) throw new Error(`Memory was not updated because it appears to contain a ${safety.reason}.`);

        const next: MemoryEntry = {
          ...previous,
          ...(input.title !== undefined ? { title: singleLine(input.title).slice(0, 120) || previous.title } : {}),
          ...(input.content !== undefined ? { content } : {}),
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(input.tags !== undefined ? { tags: uniqueStrings(input.tags) } : {}),
          ...(input.importance !== undefined ? { importance: clampInteger(input.importance, 1, 5) } : {}),
          ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          updatedAt: new Date().toISOString(),
        };

        const destinationDocument = source.filePath === destination.filePath
          ? sourceDocument
          : await this.readDocument(destination.filePath, this.headingFor(destination, context));
        const comparableEntries = destinationDocument.entries.filter((entry) => entry.id !== previous.id && entry.status !== "rejected");
        const duplicate = comparableEntries.find((entry) =>
          entry.type === next.type && normalizeForDuplicate(entry.content) === normalizeForDuplicate(next.content),
        );
        if (duplicate) throw new Error(`Update would duplicate ${duplicate.id}; update that memory instead.`);

        const nextTokens = tokenSet(next.content);
        const nearDuplicate = comparableEntries.find((entry) =>
          entry.type === next.type && similarityToEntry(entry, nextTokens) >= 0.94,
        );
        if (nearDuplicate) throw new Error(`Update is too similar to ${nearDuplicate.id}; update that memory instead.`);

        if (source.filePath === destination.filePath) {
          sourceDocument.entries[sourceIndex] = next;
          await this.writeDocument(source.filePath, sourceDocument);
        } else {
          // Write the destination first so a failed write never loses the entry, and roll it back if the source write fails.
          const destinationEntriesBefore = destinationDocument.entries.slice();
          sourceDocument.entries.splice(sourceIndex, 1);
          destinationDocument.entries.push(next);
          await this.writeDocument(destination.filePath, destinationDocument);
          try {
            await this.writeDocument(source.filePath, sourceDocument);
          } catch (error) {
            await this.writeDocument(destination.filePath, { ...destinationDocument, entries: destinationEntriesBefore }).catch(() => undefined);
            throw error;
          }
        }

        return {
          entry: next,
          scope: destination.scope,
          filePath: destination.filePath,
          ...(destination.projectRoot ? { projectRoot: destination.projectRoot } : {}),
        } satisfies LocatedEntry;
      });

      if (outcome) {
        await this.appendHistory({
          action: "update",
          id: initialEntry.id,
          title: initialEntry.title,
          reason: input.reason ?? "Updated memory",
          content: initialEntry.content,
        });
        return outcome;
      }
    }
    throw new Error(`Memory ${input.id} was not found in the current agent's accessible memory scopes.`);
  }

  async forget(context: MemoryContext, id: string, scope: SearchOptions["scope"] = "current"): Promise<ForgetResult> {
    const targets = this.targetsForSearch(context, scope ?? "current");
    const removed: string[] = [];
    for (const target of targets) {
      const forgotten = await this.withLock(target.filePath, async () => {
        const document = await this.readDocument(target.filePath, this.headingFor(target, context));
        const entry = document.entries.find((candidate) => candidate.id === id);
        if (!entry) return undefined;
        document.entries = document.entries.filter((candidate) => candidate.id !== id);
        await this.writeDocument(target.filePath, document);
        return entry;
      });
      if (forgotten) {
        removed.push(id);
        await this.appendHistory({
          action: "forget",
          id: forgotten.id,
          title: forgotten.title,
          reason: "Forgotten memory",
          content: forgotten.content,
        });
      }
    }
    return { removed: removed.length, ids: removed };
  }

  async pin(context: MemoryContext, id: string, pinned: boolean, scope: SearchOptions["scope"] = "current"): Promise<LocatedEntry> {
    return this.update(context, { id, scope, pinned, reason: pinned ? "Pinned memory" : "Unpinned memory" });
  }

  /** All visible standing rules, full text, independent of the snapshot budget. */
  async standingRules(context: MemoryContext): Promise<string> {
    const now = Date.now();
    const collected: Array<{ entry: MemoryEntry; scope: MemoryScope }> = [];
    const targets = this.targetsForSearch(context, "current");
    const documents = await Promise.all(targets.map(async (target) => ({
      target,
      doc: await this.safeReadDocument(target.filePath, this.headingFor(target, context)),
    })));
    for (const { target, doc } of documents) {
      for (const entry of doc.entries) {
        if (isVisibleEntry(entry, now) && isRuleType(entry.type) && !isTemporaryEntry(entry)) {
          collected.push({ entry, scope: target.scope });
        }
      }
    }
    collected.sort((a, b) =>
      Number(b.entry.pinned) - Number(a.entry.pinned) ||
      b.entry.importance - a.entry.importance ||
      timestamp(b.entry.updatedAt) - timestamp(a.entry.updatedAt));
    return collected.map(({ entry, scope }) => formatRuleEntry(entry, scope)).join("\n");
  }

  async snapshot(context: MemoryContext, budget: number): Promise<MemorySnapshot> {
    const targets = this.targetsForSearch(context, "current");
    const groups: Record<keyof Omit<MemorySnapshot, "omitted" | "rules" | "temporary">, string[]> = {
      sharedUser: [],
      sharedRules: [],
      sharedFacts: [],
      agentUser: [],
      agentRules: [],
      agentFacts: [],
      projectFacts: [],
      projectSharedFacts: [],
    };
    const now = Date.now();
    const items: Array<{ entry: MemoryEntry; group: keyof typeof groups; scope: MemoryScope; rule: boolean; temporary: boolean }> = [];

    const documents = await Promise.all(targets.map(async (target) => ({
      target,
      doc: await this.safeReadDocument(target.filePath, this.headingFor(target, context)),
    })));
    for (const { target, doc } of documents) {
      const group = snapshotGroup(target);
      for (const entry of doc.entries) {
        if (isVisibleEntry(entry, now)) {
          const temporary = isTemporaryEntry(entry);
          items.push({ entry, group, scope: target.scope, rule: isRuleType(entry.type) && !temporary, temporary });
        }
      }
      if (doc.manual.trim() && checkForSecrets(doc.manual).safe) {
        items.push({ entry: this.manualAsEntry(doc.manual, target), group, scope: target.scope, rule: false, temporary: false });
      }
    }

    // Rules always come first and never compete with the budget: they must never be truncated or crowded out.
    const priority = (item: (typeof items)[number]) =>
      item.rule ? 0 : item.temporary ? 1 : item.entry.pinned ? 2 : item.entry.type === "preference" ? 3 : 4;
    items.sort((a, b) =>
      priority(a) - priority(b) ||
      Number(b.entry.pinned) - Number(a.entry.pinned) ||
      b.entry.importance - a.entry.importance ||
      timestamp(b.entry.updatedAt) - timestamp(a.entry.updatedAt));

    let remaining = Math.max(0, budget);
    let omitted = 0;
    const rules: string[] = [];
    const temporary: string[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      if (item.rule) {
        const full = formatRuleEntry(item.entry, item.scope);
        rules.push(full);
        if (item.group === "sharedRules" || item.group === "agentRules") groups[item.group].push(full);
        continue;
      }
      if (remaining <= 0) {
        omitted += items.length - index;
        break;
      }
      const line = item.temporary
        ? formatTemporaryEntry(item.entry, item.scope, now)
        : formatIndexEntry(item.entry);
      if (line.length + 2 > remaining) {
        omitted += 1;
        continue;
      }
      remaining -= line.length + 2;
      if (item.temporary) temporary.push(line);
      else groups[item.group].push(line);
    }

    return {
      rules: rules.join("\n"),
      temporary: temporary.join("\n"),
      sharedUser: groups.sharedUser.join("\n"),
      sharedRules: groups.sharedRules.join("\n"),
      sharedFacts: groups.sharedFacts.join("\n"),
      agentUser: groups.agentUser.join("\n"),
      agentRules: groups.agentRules.join("\n"),
      agentFacts: groups.agentFacts.join("\n"),
      projectFacts: groups.projectFacts.join("\n"),
      projectSharedFacts: groups.projectSharedFacts.join("\n"),
      omitted,
    };
  }

  async status(context: MemoryContext): Promise<{ rootDir: string; agentId: string; project?: string; counts: Record<string, number>; pending: number; temporary: number; nextExpiry?: string }> {
    const targets = this.targetsForSearch(context, "current");
    const counts: Record<string, number> = { shared: 0, agent: 0, project: 0, project_shared: 0 };
    const now = Date.now();
    let pending = 0;
    let temporary = 0;
    let nextExpiry: string | undefined;
    for (const target of targets) {
      const document = await this.safeReadDocument(target.filePath, this.headingFor(target, context));
      pending += document.entries.filter((entry) => entry.status === "pending").length;
      for (const entry of document.entries.filter((candidate) => isVisibleEntry(candidate, now))) {
        if (!isTemporaryEntry(entry)) continue;
        temporary += 1;
        if (entry.expiresAt && (!nextExpiry || timestamp(entry.expiresAt) < timestamp(nextExpiry))) nextExpiry = entry.expiresAt;
      }
      counts[target.scope] = (counts[target.scope] ?? 0) + document.entries.filter((entry) => isVisibleEntry(entry, now)).length + (document.manual.trim() && checkForSecrets(document.manual).safe ? 1 : 0);
    }
    return {
      rootDir: this.rootDir,
      agentId: safeSlug(context.agentId),
      ...(context.projectRoot ? { project: context.projectRoot } : {}),
      counts,
      pending,
      temporary,
      ...(nextExpiry ? { nextExpiry } : {}),
    };
  }

  /** Remove expired temporary entries and (optionally) entries bound to a finished session. */
  async sweep(options: SweepOptions = {}): Promise<SweptEntry[]> {
    const now = options.now ?? Date.now();
    const files: Array<{ filePath: string; scope: MemoryScope }> = [];
    const names = ["USER.md", "STANDING.md", "MEMORY.md"];
    for (const name of names) files.push({ filePath: path.join(this.rootDir, "shared", name), scope: "shared" });
    for (const agent of await listDirectories(path.join(this.rootDir, "agents"))) {
      for (const name of names) files.push({ filePath: path.join(this.rootDir, "agents", agent, name), scope: "agent" });
    }
    for (const project of await listDirectories(path.join(this.rootDir, "projects"))) {
      files.push({ filePath: path.join(this.rootDir, "projects", project, "shared", "MEMORY.md"), scope: "project_shared" });
      for (const agent of await listDirectories(path.join(this.rootDir, "projects", project, "agents"))) {
        files.push({ filePath: path.join(this.rootDir, "projects", project, "agents", agent, "MEMORY.md"), scope: "project" });
      }
    }

    const removed: SweptEntry[] = [];
    for (const file of files) {
      let swept: Array<{ entry: MemoryEntry; reason: string }> = [];
      try {
        // Cheap check from the cached parse: only lock files that actually have something to remove.
        const peek = await this.readCachedDocument(file.filePath, "Memory");
        const candidate = peek.entries.some((entry) =>
          isExpiredEntry(entry, now) || (!!options.sessionId && entry.sessionId === options.sessionId),
        );
        if (!candidate) continue;
        swept = await this.withLock(file.filePath, async () => {
          const raw = await this.readRaw(file.filePath);
          if (!raw) return [];
          const heading = raw.match(/^# ([^\n]*)/)?.[1]?.trim() || "Memory";
          const document = this.parseDocument(raw, heading);
          const entries: Array<{ entry: MemoryEntry; reason: string }> = [];
          document.entries = document.entries.filter((entry) => {
            if (isExpiredEntry(entry, now)) {
              entries.push({ entry, reason: "Expired temporary memory" });
              return false;
            }
            if (options.sessionId && entry.sessionId === options.sessionId) {
              entries.push({ entry, reason: "Task finished; session temporary memory cleared" });
              return false;
            }
            return true;
          });
          if (entries.length) await this.writeDocument(file.filePath, document);
          return entries;
        });
      } catch (error) {
        console.warn(`[opencode-persistance-memory] sweep skipped ${path.basename(file.filePath)}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      for (const { entry, reason } of swept) {
        removed.push({ id: entry.id, title: entry.title, scope: file.scope, reason });
        await this.appendHistory({
          action: options.sessionId && entry.sessionId === options.sessionId ? "session-end" : "expire",
          id: entry.id,
          title: entry.title,
          reason,
          content: entry.content,
        });
      }
    }
    return removed;
  }

  async overview(): Promise<MemoryOverview> {
    const scopes: Record<MemoryScope, number> = { shared: 0, agent: 0, project: 0, project_shared: 0 };
    const types = new Map<MemoryType, number>();
    const agents = new Map<string, number>();
    let bytes = 0;
    let pending = 0;
    let temporary = 0;
    const now = Date.now();
    const files = ["USER.md", "STANDING.md", "MEMORY.md"];

    const countFile = async (filePath: string, scope: MemoryScope, agentName?: string) => {
      let document: MemoryDocument;
      try {
        const info = await stat(filePath);
        if (info.size > this.maxFileBytes) throw new Error(`Memory file is too large to safely load: ${filePath}`);
        bytes += info.size;
        document = await this.readCachedDocument(filePath, "");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
        console.warn(`[opencode-persistance-memory] skipped unreadable memory file: ${error instanceof Error ? error.message : String(error)}`);
        return 0;
      }
      const safeEntries = document.entries.filter((entry) => isVisibleEntry(entry, now));
      pending += document.entries.filter((entry) => entry.status === "pending").length;
      temporary += safeEntries.filter(isTemporaryEntry).length;
      for (const entry of safeEntries) types.set(entry.type, (types.get(entry.type) ?? 0) + 1);
      const manual = document.manual.trim() && checkForSecrets(document.manual).safe ? 1 : 0;
      const count = safeEntries.length + manual;
      scopes[scope] += count;
      if (agentName) agents.set(agentName, (agents.get(agentName) ?? 0) + count);
      return count;
    };

    for (const file of files) await countFile(path.join(this.rootDir, "shared", file), "shared");

    for (const agent of await listDirectories(path.join(this.rootDir, "agents"))) {
      for (const file of files) await countFile(path.join(this.rootDir, "agents", agent, file), "agent", agent);
    }

    let projects = 0;
    for (const project of await listDirectories(path.join(this.rootDir, "projects"))) {
      let count = await countFile(path.join(this.rootDir, "projects", project, "shared", "MEMORY.md"), "project_shared");
      for (const agent of await listDirectories(path.join(this.rootDir, "projects", project, "agents"))) {
        count += await countFile(path.join(this.rootDir, "projects", project, "agents", agent, "MEMORY.md"), "project", agent);
      }
      if (count > 0) projects += 1;
    }

    return {
      rootDir: this.rootDir,
      entries: scopes.shared + scopes.agent + scopes.project + scopes.project_shared,
      pending,
      temporary,
      bytes,
      scopes,
      agents: [...agents.entries()].filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]).map(([name, entries]) => ({ name, entries })),
      projects,
      types: [...types.entries()].sort((a, b) => b[1] - a[1]).map(([type, count]) => ({ type, count })),
    };
  }

  async listPending(): Promise<LocatedEntry[]> {
    const files: Array<{ filePath: string; scope: MemoryScope }> = [];
    const names = ["USER.md", "STANDING.md", "MEMORY.md"];
    for (const name of names) files.push({ filePath: path.join(this.rootDir, "shared", name), scope: "shared" });
    for (const agent of await listDirectories(path.join(this.rootDir, "agents"))) {
      for (const name of names) files.push({ filePath: path.join(this.rootDir, "agents", agent, name), scope: "agent" });
    }
    for (const project of await listDirectories(path.join(this.rootDir, "projects"))) {
      files.push({ filePath: path.join(this.rootDir, "projects", project, "shared", "MEMORY.md"), scope: "project_shared" });
      for (const agent of await listDirectories(path.join(this.rootDir, "projects", project, "agents"))) {
        files.push({ filePath: path.join(this.rootDir, "projects", project, "agents", agent, "MEMORY.md"), scope: "project" });
      }
    }
    const pending: LocatedEntry[] = [];
    for (const file of files) {
      const document = await this.safeReadDocument(file.filePath, "Pending memory");
      for (const entry of document.entries) {
        if (entry.status === "pending") pending.push({ entry, scope: file.scope, filePath: file.filePath });
      }
    }
    return pending.sort((a, b) => timestamp(b.entry.createdAt) - timestamp(a.entry.createdAt));
  }

  /** User-only moderation from the TUI. Returns false when the entry is gone or no longer pending. */
  async moderate(filePath: string, id: string, status: "active" | "rejected"): Promise<boolean> {
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(`${this.rootDir}${path.sep}`)) throw new Error("Refusing to moderate a memory outside the memory root.");
    return this.withLock(resolved, async () => {
      const raw = await this.readRaw(resolved);
      if (!raw) return false;
      const heading = raw.match(/^# ([^\n]*)/)?.[1]?.trim() || "Memory";
      const document = this.parseDocument(raw, heading);
      const index = document.entries.findIndex((entry) => entry.id === id);
      if (index < 0) return false;
      const entry = document.entries[index]!;
      if (entry.status !== "pending") return false;
      document.entries[index] = { ...entry, status, updatedAt: new Date().toISOString() };
      await this.writeDocument(resolved, document);
      return true;
    });
  }

  private targetsForSearch(context: MemoryContext, scope: SearchOptions["scope"]): FileTarget[] {
    const all: FileTarget[] = [];
    const kinds: Array<FileTarget["kind"]> = ["user", "standing", "memory"];
    const addScope = (targetScope: MemoryScope) => {
      if (targetScope === "shared") {
        for (const kind of kinds) all.push({ scope: targetScope, kind, filePath: path.join(this.rootDir, "shared", `${kind === "user" ? "USER" : kind === "standing" ? "STANDING" : "MEMORY"}.md`) });
      } else if (targetScope === "agent") {
        for (const kind of kinds) all.push({ scope: targetScope, kind, filePath: path.join(this.rootDir, "agents", safeSlug(context.agentId), `${kind === "user" ? "USER" : kind === "standing" ? "STANDING" : "MEMORY"}.md`) });
      } else {
        if (!context.projectRoot) return;
        const project = this.projectDirectory(context.projectRoot, context.projectId);
        if (targetScope === "project") {
          all.push({ scope: "project", kind: "memory", filePath: path.join(project, "agents", safeSlug(context.agentId), "MEMORY.md"), projectRoot: context.projectRoot });
        } else {
          all.push({ scope: "project_shared", kind: "memory", filePath: path.join(project, "shared", "MEMORY.md"), projectRoot: context.projectRoot });
        }
      }
    };

    if (!scope || scope === "current" || scope === "all") {
      addScope("shared");
      addScope("agent");
      addScope("project");
      addScope("project_shared");
    } else addScope(scope);
    return all;
  }

  private targetFor(context: MemoryContext, scope: MemoryScope, type: MemoryType): FileTarget {
    if (scope === "project" || scope === "project_shared") {
      const target = this.targetsForSearch(context, scope)[0];
      if (!target) throw new Error("Project-scoped memory requires an active project directory.");
      return target;
    }

    const kind = USER_TYPES.has(type) ? "user" : RULE_TYPES.has(type) ? "standing" : "memory";
    const target = this.targetsForSearch(context, scope).find((candidate) => candidate.kind === kind);
    if (!target) throw new Error("Unable to resolve the requested memory scope.");
    return target;
  }

  private projectDirectory(projectRoot: string, projectId?: string): string {
    // Prefer OpenCode's Project.ID so worktrees share project memory.
    const identity = projectId ? `opencode-project:${projectId}` : path.resolve(projectRoot);
    const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12);
    const name = safeSlug(projectId || path.basename(path.resolve(projectRoot)), "project");
    return path.join(this.rootDir, "projects", `${name}-${hash}`);
  }

  private headingFor(target: FileTarget, context: MemoryContext): string {
    if (target.scope === "shared") return `Shared ${target.kind} memory`;
    if (target.scope === "agent") return `${safeSlug(context.agentId)} ${target.kind} memory`;
    if (target.scope === "project_shared") return `Shared project memory — ${path.basename(target.projectRoot ?? "project")}`;
    return `${safeSlug(context.agentId)} project memory — ${path.basename(target.projectRoot ?? "project")}`;
  }

  private async ensureParent(filePath: string): Promise<void> {
    const parent = path.dirname(path.resolve(filePath));
    if (this.ensuredDirs.has(parent)) return;
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await chmod(parent, 0o700).catch(() => undefined);
    this.ensuredDirs.add(parent);
  }

  private async readRaw(filePath: string): Promise<string> {
    try {
      const info = await stat(filePath);
      if (info.size > this.maxFileBytes) throw new Error(`Memory file is too large to safely load: ${filePath}`);
      return await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  private async readDocument(filePath: string, heading: string): Promise<MemoryDocument> {
    return this.parseDocument(await this.readRaw(filePath), heading);
  }

  private async readCachedDocument(filePath: string, heading: string): Promise<MemoryDocument> {
    const key = path.resolve(filePath);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.documentCache.delete(key);
        return { heading, manual: "", entries: [], orphans: [] };
      }
      throw error;
    }
    const cached = this.documentCache.get(key);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs && cached.size === info.size && cached.ino === info.ino) {
      return cached.document;
    }
    if (info.size > this.maxFileBytes) throw new Error(`Memory file is too large to safely load: ${filePath}`);
    const document = this.parseDocument(await readFile(filePath, "utf8"), heading);
    this.documentCache.set(key, { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, ino: info.ino, document });
    return document;
  }

  private async safeReadDocument(filePath: string, heading: string): Promise<MemoryDocument> {
    try {
      return await this.readCachedDocument(filePath, heading);
    } catch (error) {
      console.warn(`[opencode-persistance-memory] skipped unreadable memory file: ${error instanceof Error ? error.message : String(error)}`);
      return { heading, manual: "", entries: [], orphans: [] };
    }
  }

  private parseDocument(raw: string, heading: string): MemoryDocument {
    if (!raw) return { heading, manual: "", entries: [], orphans: [] };

    const entries: MemoryEntry[] = [];
    const orphans: string[] = [];
    const manualParts: string[] = [];
    let cursor = 0;
    const pattern = /<!-- OPM:ENTRY (\{[^\n]*\}) -->\n([\s\S]*?)\n<!-- OPM:END -->/g;
    for (const match of raw.matchAll(pattern)) {
      const start = match.index ?? 0;
      try {
        const metadata = JSON.parse(match[1]!) as ParsedMetadata;
        const body = unescapeManagedContent((match[2] ?? "").replace(/^### [^\n]*\n(?:\n)?/, ""));
        const content = cleanMarkdown(body);
        if (!isValidMetadata(metadata) || !content) throw new Error("invalid managed entry");
        entries.push({
          ...metadata,
          title: singleLine(metadata.title).slice(0, 120) || "Untitled memory",
          content,
          tags: uniqueStrings(metadata.tags),
          status: metadata.status ?? "active",
        });
      } catch {
        // Keep malformed managed blocks verbatim (and out of retrieval) so rewrites never drop them.
        orphans.push(match[0]);
      }
      manualParts.push(raw.slice(cursor, start));
      cursor = start + match[0].length;
    }
    manualParts.push(raw.slice(cursor));
    const manual = manualParts.join("")
      .replace(/^\s*# .*\n?/m, "")
      .replace(/<!-- OPM:MANAGED BELOW -->/g, "")
      .trim();
    return { heading, manual, entries, orphans };
  }

  private async writeDocument(filePath: string, document: MemoryDocument): Promise<void> {
    const lines = [`# ${document.heading}`, "", "<!-- OPM:MANAGED BELOW -->"];
    if (document.manual.trim()) lines.push("", document.manual.trim());
    if (document.entries.length) lines.push("");
    for (const entry of document.entries) {
      const metadata: ParsedMetadata = {
        id: entry.id,
        title: entry.title,
        type: entry.type,
        tags: entry.tags,
        importance: entry.importance,
        confidence: entry.confidence,
        source: entry.source,
        pinned: entry.pinned,
        ...(entry.status !== "active" ? { status: entry.status } : {}),
        ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
      const safeContent = escapeManagedContent(entry.content);
      lines.push(`${ENTRY_OPEN}${JSON.stringify(metadata)} -->`, `### ${entry.title.replace(/[\r\n]+/g, " ")}`, "", safeContent, ENTRY_CLOSE, "");
    }
    for (const orphan of document.orphans ?? []) lines.push("", orphan);
    const output = `${lines.join("\n").trimEnd()}\n`;
    if (Buffer.byteLength(output, "utf8") > this.maxFileBytes) {
      throw new Error(`Memory file limit reached (${this.maxFileBytes} bytes): ${path.basename(filePath)}. Consolidate or remove old entries first.`);
    }
    await this.atomicWrite(filePath, output);
  }

  private async atomicWrite(filePath: string, content: string): Promise<void> {
    await this.ensureParent(filePath);
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(tempPath, filePath);
      this.documentCache.delete(path.resolve(filePath));
      const directory = await open(path.dirname(filePath), "r").catch(() => undefined);
      if (directory) {
        await directory.sync().catch(() => undefined);
        await directory.close().catch(() => undefined);
      }
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  private async withLocks<T>(filePaths: string[], operation: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(filePaths.map((filePath) => path.resolve(filePath)))].sort();
    const acquire = async (index: number): Promise<T> => {
      if (index >= ordered.length) return operation();
      return this.withLock(ordered[index]!, () => acquire(index + 1));
    };
    return acquire(0);
  }

  private async withLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
    await this.ensureParent(filePath);
    const lockPath = `${filePath}.lock`;
    const deadline = Date.now() + this.lockTimeoutMs;
    let lockHandle: Awaited<ReturnType<typeof open>> | undefined;

    while (!lockHandle) {
      try {
        const candidate = await open(lockPath, "wx", 0o600);
        try {
          await candidate.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8");
          lockHandle = candidate;
        } catch (error) {
          await candidate.close().catch(() => undefined);
          await unlink(lockPath).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > this.staleLockMs) {
            const recheck = await stat(lockPath).catch(() => undefined);
            if (recheck && recheck.ino === info.ino && recheck.mtimeMs === info.mtimeMs) {
              await unlink(lockPath).catch(() => undefined);
            }
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for memory lock: ${path.basename(filePath)}`);
        await sleep(35);
      }
    }

    try {
      return await operation();
    } finally {
      await lockHandle.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
    }
  }

  private async appendHistory(record: { action: string; id: string; title: string; reason: string; content: string }): Promise<void> {
    const filePath = path.join(this.rootDir, "archive", "history.md");
    await this.withLock(filePath, async () => {
      const previous = await this.readHistory(filePath);
      const title = checkForSecrets(record.title).safe ? record.title : "[title omitted: secret-like]";
      const reason = checkForSecrets(record.reason).safe ? record.reason : "[reason omitted: secret-like]";
      const content = checkForSecrets(record.content).safe ? record.content : "[content omitted: secret-like]";
      const block = [
        `\n## ${new Date().toISOString()} — ${record.action} ${record.id}`,
        `- Title: ${title}`,
        `- Reason: ${reason}`,
        "",
        content,
        "",
      ].join("\n");
      let next = `${previous.trimEnd()}\n${block}`;
      while (Buffer.byteLength(next, "utf8") > this.maxHistoryBytes) {
        const first = next.indexOf("\n## ");
        if (first < 0) break;
        const following = next.indexOf("\n## ", first + 1);
        if (following < 0) break;
        next = `${next.slice(0, first)}${next.slice(following)}`;
      }
      await this.atomicWrite(filePath, next);
    });
  }

  private async readHistory(filePath: string): Promise<string> {
    const header = "# Memory history\n";
    try {
      const info = await stat(filePath);
      if (info.size <= this.maxHistoryBytes) return await readFile(filePath, "utf8");
      const handle = await open(filePath, "r");
      try {
        const size = Math.min(info.size, this.maxHistoryBytes);
        const buffer = Buffer.allocUnsafe(size);
        await handle.read(buffer, 0, size, info.size - size);
        const tail = buffer.toString("utf8");
        const firstSection = tail.indexOf("\n## ");
        return `${header}${firstSection >= 0 ? tail.slice(firstSection) : ""}`;
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return header;
      throw error;
    }
  }

  private manualAsEntry(content: string, target: FileTarget): MemoryEntry {
    const now = new Date(0).toISOString();
    return {
      id: "manual-notes",
      title: `Manual notes (${path.basename(target.filePath)})`,
      content,
      type: "fact",
      tags: [target.scope, "manual"],
      importance: 4,
      confidence: "explicit",
      source: "user_direct",
      pinned: true,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
  }
}

async function listDirectories(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => item.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function resolveMemoryRoot(configuredRoot?: string): string {
  const value = configuredRoot?.trim() || process.env.OPM_MEMORY_DIR?.trim();
  if (!value) return MemoryStore.defaultRoot();
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return path.resolve(value);
}

function normalizeForDuplicate(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").replace(/[.!?`*_#]/g, "").trim();
}

function escapeManagedContent(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/<!--/g, "&lt;!--");
}

function unescapeManagedContent(value: string): string {
  return value.replace(/&lt;!--/g, "<!--").replace(/&amp;/g, "&");
}

function neutralizeMemoryTags(value: string): string {
  return value.replace(/<\s*(\/?)\s*(persistent-memory|opencode-persistance-memory)/gi, "&lt;$1$2");
}

function firstLine(value: string): string {
  return value.split("\n", 1)[0]?.replace(/^#+\s*/, "") ?? "Untitled memory";
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => singleLine(value).toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 12);
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isValidMetadata(value: unknown): value is ParsedMetadata {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<ParsedMetadata>;
  const statusOk = item.status === undefined || (typeof item.status === "string" && STATUS_SET.has(item.status));
  const expiresOk = item.expiresAt === undefined || (typeof item.expiresAt === "string" && Number.isFinite(Date.parse(item.expiresAt)));
  const sessionOk = item.sessionId === undefined || (typeof item.sessionId === "string" && item.sessionId.length > 0 && item.sessionId.length <= 120);
  return typeof item.id === "string" && /^mem_[a-f0-9]{12}$/i.test(item.id) &&
    typeof item.title === "string" && item.title.length <= 120 &&
    typeof item.type === "string" && ["preference", "rule", "correction", "lesson", "failure", "workflow", "fact", "decision"].includes(item.type) &&
    Array.isArray(item.tags) && item.tags.length <= 64 && item.tags.every((tag) => typeof tag === "string" && tag.length <= 120) &&
    typeof item.importance === "number" && Number.isInteger(item.importance) && item.importance >= 1 && item.importance <= 5 &&
    ["explicit", "verified", "inferred"].includes(String(item.confidence)) &&
    ["user_direct", "user_correction", "agent_verified", "project_observation"].includes(String(item.source)) &&
    typeof item.pinned === "boolean" && statusOk && expiresOk && sessionOk &&
    typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt)) &&
    typeof item.updatedAt === "string" && Number.isFinite(Date.parse(item.updatedAt));
}

function isSafeEntry(entry: MemoryEntry): boolean {
  let safe = entrySafetyCache.get(entry);
  if (safe === undefined) {
    safe = checkForSecrets([entry.title, ...entry.tags, entry.content].join("\n")).safe;
    entrySafetyCache.set(entry, safe);
  }
  return safe;
}

function isVisibleEntry(entry: MemoryEntry, now = Date.now()): boolean {
  return entry.status === "active" && isSafeEntry(entry) && !isExpiredEntry(entry, now);
}

function matchesFilter(entry: MemoryEntry, filter?: EntryFilter): boolean {
  if (!filter) return true;
  if (filter.type && entry.type !== filter.type) return false;
  if (filter.tags?.length) {
    const available = new Set(entry.tags);
    for (const tag of uniqueStrings(filter.tags)) {
      if (!available.has(tag)) return false;
    }
  }
  return true;
}

function snapshotGroup(target: FileTarget): keyof Omit<MemorySnapshot, "omitted" | "rules" | "temporary"> {
  if (target.scope === "shared") return target.kind === "user" ? "sharedUser" : target.kind === "standing" ? "sharedRules" : "sharedFacts";
  if (target.scope === "agent") return target.kind === "user" ? "agentUser" : target.kind === "standing" ? "agentRules" : "agentFacts";
  return target.scope === "project" ? "projectFacts" : "projectSharedFacts";
}

function formatRuleEntry(entry: MemoryEntry, scope: MemoryScope): string {
  const meta = [
    `[${entry.id}]`,
    `(${scope} · ${entry.type} · ${entry.importance}/5${entry.pinned ? " · pinned" : ""})`,
    entry.title,
  ].join(" ");
  const body = entry.content.replace(/\s+/g, " ").trim();
  return neutralizeMemoryTags(`- ${meta}: ${body}`);
}

function purgeExpiredEntries(document: MemoryDocument, now: number): MemoryEntry[] {
  const expired: MemoryEntry[] = [];
  document.entries = document.entries.filter((entry) => {
    if (!isExpiredEntry(entry, now)) return true;
    expired.push(entry);
    return false;
  });
  return expired;
}

function formatTemporaryEntry(entry: MemoryEntry, scope: MemoryScope, now: number): string {
  const expiry = entry.expiresAt ? `expires in ${formatExpiry(entry.expiresAt, now)}` : "cleared when task finishes";
  const meta = `[${entry.id}] ${entry.title} (temp · ${expiry} · ${scope})`;
  const excerpt = entry.content.replace(/\s+/g, " ").trim();
  const body = excerpt.length > 200 ? `${excerpt.slice(0, 199).trimEnd()}…` : excerpt;
  return neutralizeMemoryTags(`- ${meta}: ${body}`);
}

function formatIndexEntry(entry: MemoryEntry): string {
  const meta = [
    `[${entry.id}] ${entry.title}`,
    `(${entry.type} · ${entry.importance}/5${entry.pinned ? " · pinned" : ""})`,
    entry.tags.length ? `#${entry.tags.join(",")}` : "",
  ].filter(Boolean).join(" ");
  const excerpt = entry.content.replace(/\s+/g, " ").trim();
  const max = entry.pinned || entry.importance >= 5 ? 220 : 140;
  const body = excerpt.length > max ? `${excerpt.slice(0, max - 1).trimEnd()}…` : excerpt;
  return neutralizeMemoryTags(`- ${meta}: ${body}`);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
