import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { MemoryStore } from "../src/memory-store.ts";

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "opm-memory-test-"));
  const store = new MemoryStore({ rootDir: root });
  await store.initialize();
  return { root, store, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("agent memory is isolated and shared memory is deliberately visible", async () => {
  const f = await fixture();
  try {
    await f.store.add({ agentId: "hunter" }, {
      scope: "agent", type: "lesson", title: "Recon workflow", content: "Use passive DNS before active probing.", source: "agent_verified", confidence: "verified",
    });
    const hunter = await f.store.search({ agentId: "hunter" }, { query: "passive DNS" });
    const build = await f.store.search({ agentId: "build" }, { query: "passive DNS" });
    assert.equal(hunter.length, 1);
    assert.equal(build.length, 0);
    assert.equal((await f.store.read({ agentId: "hunter" }, hunter[0]!.entry.id))?.entry.id, hunter[0]!.entry.id);
    assert.equal(await f.store.read({ agentId: "build" }, hunter[0]!.entry.id), undefined);

    await f.store.add({ agentId: "hunter" }, {
      scope: "shared", type: "preference", content: "Prefer concise explanations.", source: "user_direct", confidence: "explicit",
    });
    const buildShared = await f.store.search({ agentId: "build" }, { query: "concise explanations" });
    assert.equal(buildShared.length, 1);
    assert.equal(buildShared[0]?.scope, "shared");
  } finally {
    await f.cleanup();
  }
});

test("project memory is isolated by project and by agent", async () => {
  const f = await fixture();
  try {
    const projectA = path.join(f.root, "work", "alpha");
    const projectB = path.join(f.root, "work", "beta");
    await f.store.add({ agentId: "hunter", projectRoot: projectA }, {
      scope: "project", type: "fact", content: "Alpha uses a GraphQL API.",
    });
    assert.equal((await f.store.search({ agentId: "hunter", projectRoot: projectA }, { query: "GraphQL" })).length, 1);
    assert.equal((await f.store.search({ agentId: "hunter", projectRoot: projectB }, { query: "GraphQL" })).length, 0);
    assert.equal((await f.store.search({ agentId: "build", projectRoot: projectA }, { query: "GraphQL" })).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("project-shared memory can be intentionally shared between agents", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter", projectRoot: "/tmp/shared-project" };
    await f.store.add(context, { scope: "project_shared", type: "decision", content: "This project uses PostgreSQL." });
    const result = await f.store.search({ agentId: "build", projectRoot: "/tmp/shared-project" }, { query: "PostgreSQL" });
    assert.equal(result.length, 1);
    assert.equal(result[0]?.scope, "project_shared");
  } finally {
    await f.cleanup();
  }
});

test("exact duplicates are not written twice", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "build" };
    const first = await f.store.add(context, { scope: "agent", type: "rule", content: "Never commit credentials." });
    const second = await f.store.add(context, { scope: "agent", type: "rule", content: "Never commit credentials." });
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.duplicateOf, first.entry.id);
  } finally {
    await f.cleanup();
  }
});

test("secret-like content is rejected before it reaches disk", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.store.add({ agentId: "build" }, {
        scope: "agent", type: "fact", content: "Remember the staging host.", title: "password=1234567890abcdef",
      }),
      /appears to contain/,
    );
    const results = await f.store.list({ agentId: "build" });
    assert.equal(results.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("search and list filter by type and require all requested tags", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    await f.store.add(context, { scope: "agent", type: "preference", content: "Use compact tables for comparisons.", tags: ["ui", "tables"] });
    await f.store.add(context, { scope: "agent", type: "fact", content: "Use PostgreSQL for persistence.", tags: ["api", "db"] });
    await f.store.add(context, { scope: "agent", type: "fact", content: "Use tables for migrations.", tags: ["api"] });

    const prefs = await f.store.search(context, { query: "use tables", type: "preference" });
    assert.equal(prefs.length, 1);
    assert.equal(prefs[0]?.entry.type, "preference");

    const bothTags = await f.store.search(context, { query: "persistence", tags: ["api", "db"] });
    assert.equal(bothTags.length, 1);
    assert.match(bothTags[0]!.entry.content, /PostgreSQL/);

    const listed = await f.store.list(context, "agent", 30, { type: "fact", tags: ["api"] });
    assert.equal(listed.length, 2);
  } finally {
    await f.cleanup();
  }
});

test("exact phrase matches score above scattered tokens", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const phrase = await f.store.add(context, { scope: "agent", type: "fact", content: "The API client lives in src/core." });
    await f.store.add(context, { scope: "agent", type: "fact", content: "A client for the API lives elsewhere." });
    const results = await f.store.search(context, { query: "api client" });
    assert.equal(results[0]?.entry.id, phrase.entry.id);
    assert.ok(results[0]!.score > results[1]!.score);
  } finally {
    await f.cleanup();
  }
});

test("pending memories stay hidden until the user approves them", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const saved = await f.store.add(context, {
      scope: "agent", type: "rule", title: "Needs review", content: "Never deploy on Fridays.", status: "pending",
    });
    assert.equal(saved.entry.status, "pending");
    assert.equal((await f.store.search(context, { query: "deploy Fridays" })).length, 0);
    assert.equal((await f.store.list(context)).length, 0);
    assert.equal(await f.store.read(context, saved.entry.id), undefined);
    const snapshot = await f.store.snapshot(context, 2000);
    assert.doesNotMatch(snapshot.rules, /deploy on Fridays/);
    assert.doesNotMatch(snapshot.agentFacts, /deploy on Fridays/);
    const overview = await f.store.overview();
    assert.equal(overview.entries, 0);
    assert.equal(overview.pending, 1);

    const pending = await f.store.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.entry.id, saved.entry.id);
    assert.equal(await f.store.moderate(pending[0]!.filePath, saved.entry.id, "active"), true);
    assert.equal((await f.store.search(context, { query: "deploy Fridays" })).length, 1);
    assert.equal((await f.store.read(context, saved.entry.id))?.entry.status, "active");
    assert.equal((await f.store.overview()).pending, 0);

    const rejected = await f.store.add(context, {
      scope: "agent", type: "fact", content: "Temporary rejected note.", status: "pending",
    });
    const rejectedItem = (await f.store.listPending()).find((item) => item.entry.id === rejected.entry.id);
    assert.ok(rejectedItem);
    assert.equal(await f.store.moderate(rejectedItem.filePath, rejected.entry.id, "rejected"), true);
    assert.equal(await f.store.read(context, rejected.entry.id), undefined);
    assert.equal(await f.store.moderate(rejectedItem.filePath, rejected.entry.id, "active"), false);
    assert.equal((await f.store.listPending()).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("existing entries without a status field remain active", async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, "agents", "hunter", "MEMORY.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "# Hunter memory\n\n<!-- OPM:MANAGED BELOW -->\n\n<!-- OPM:ENTRY {\"id\":\"mem_aaaaaaaaaaaa\",\"title\":\"Legacy\",\"type\":\"fact\",\"tags\":[],\"importance\":3,\"confidence\":\"inferred\",\"source\":\"agent_verified\",\"pinned\":false,\"createdAt\":\"2026-01-01T00:00:00.000Z\",\"updatedAt\":\"2026-01-01T00:00:00.000Z\"} -->\n### Legacy\n\nLegacy memory body.\n<!-- OPM:END -->\n", "utf8");
    const read = await f.store.read({ agentId: "hunter" }, "mem_aaaaaaaaaaaa");
    assert.equal(read?.entry.status, "active");
    assert.equal(read?.entry.content, "Legacy memory body.");
  } finally {
    await f.cleanup();
  }
});

test("rejected memories do not block saving the same memory again", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const saved = await f.store.add(context, {
      scope: "agent", type: "lesson", content: "Temporary workflow note.", status: "pending",
    });
    const pending = (await f.store.listPending()).find((item) => item.entry.id === saved.entry.id);
    assert.ok(pending);
    assert.equal(await f.store.moderate(pending.filePath, saved.entry.id, "rejected"), true);
    const again = await f.store.add(context, {
      scope: "agent", type: "lesson", content: "Temporary workflow note.", status: "pending",
    });
    assert.equal(again.created, true);
    assert.notEqual(again.entry.id, saved.entry.id);
  } finally {
    await f.cleanup();
  }
});

test("update, pin and forget operate on the selected agent's memory only", async () => {
  const f = await fixture();
  try {
    const hunter = { agentId: "hunter" };
    const build = { agentId: "build" };
    const saved = await f.store.add(hunter, { scope: "agent", type: "lesson", content: "Use curl -I for header checks." });
    const changed = await f.store.update(hunter, { id: saved.entry.id, content: "Use curl -svI for detailed header checks." });
    assert.equal(changed.entry.content, "Use curl -svI for detailed header checks.");
    await f.store.pin(hunter, saved.entry.id, true);
    assert.equal((await f.store.list(hunter))[0]?.entry.pinned, true);
    assert.equal((await f.store.forget(build, saved.entry.id)).removed, 0);
    assert.equal((await f.store.forget(hunter, saved.entry.id)).removed, 1);
    assert.equal((await f.store.list(hunter)).length, 0);
    const history = await readFile(path.join(f.root, "archive", "history.md"), "utf8");
    assert.match(history, /Use curl -I for header checks/);
    assert.match(history, /Use curl -svI for detailed header checks/);
    assert.match(history, /action: "forget"|forget mem_|Forgotten memory/);
  } finally {
    await f.cleanup();
  }
});

test("human-written Markdown outside managed blocks is preserved and searchable", async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, "agents", "hunter", "MEMORY.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "# Hunter notes\n\n## Manual note\nPrefer low-noise recon.\n", "utf8");
    const results = await f.store.search({ agentId: "hunter" }, { query: "low-noise recon" });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.entry.id, "manual-notes");
    await f.store.add({ agentId: "hunter" }, { scope: "agent", type: "lesson", content: "Rate-limit active checks." });
    const after = await readFile(file, "utf8");
    assert.match(after, /Prefer low-noise recon/);
    assert.match(after, /Rate-limit active checks/);
  } finally {
    await f.cleanup();
  }
});

test("changing a memory type moves it into the correct category file", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const saved = await f.store.add(context, {
      scope: "agent",
      type: "lesson",
      content: "Keep the recon output low-noise.",
    });
    const updated = await f.store.update(context, {
      id: saved.entry.id,
      type: "rule",
      content: "Always keep recon output low-noise.",
    });
    assert.equal(updated.entry.type, "rule");
    assert.match(updated.filePath, /STANDING\.md$/);
    const oldFile = await readFile(path.join(f.root, "agents", "hunter", "MEMORY.md"), "utf8");
    const newFile = await readFile(path.join(f.root, "agents", "hunter", "STANDING.md"), "utf8");
    assert.doesNotMatch(oldFile, new RegExp(saved.entry.id));
    assert.match(newFile, new RegExp(saved.entry.id));
  } finally {
    await f.cleanup();
  }
});

test("project scope accepts all memory categories without leaking to other agents", async () => {
  const f = await fixture();
  try {
    const projectRoot = path.join(f.root, "projects", "opm");
    const context = { agentId: "build", projectRoot };
    await f.store.add(context, {
      scope: "project",
      type: "rule",
      content: "Never edit generated files in this repository.",
    });
    const own = await f.store.search(context, { query: "generated files" });
    const other = await f.store.search({ agentId: "hunter", projectRoot }, { query: "generated files" });
    assert.equal(own.length, 1);
    assert.equal(other.length, 0);
  } finally {
    await f.cleanup();
  }
});


test("secret-like manual notes remain on disk but are excluded from retrieval", async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, "agents", "hunter", "MEMORY.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "# Hunter notes\n\n## Temporary note\napi_key=1234567890abcdef1234567890\n", "utf8");
    assert.equal((await f.store.search({ agentId: "hunter" }, { query: "Temporary note" })).length, 0);
    assert.equal((await f.store.list({ agentId: "hunter" })).length, 0);
    await f.store.add({ agentId: "hunter" }, { scope: "agent", type: "lesson", content: "Use passive DNS first." });
    const preserved = await readFile(file, "utf8");
    assert.match(preserved, /api_key=1234567890abcdef1234567890/);
    assert.match(preserved, /Use passive DNS first/);
  } finally {
    await f.cleanup();
  }
});

test("writes stop at the configured per-file size limit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opm-memory-limit-"));
  const store = new MemoryStore({ rootDir: root, maxFileBytes: 160 });
  await store.initialize();
  try {
    await assert.rejects(
      store.add({ agentId: "build" }, { scope: "agent", type: "lesson", content: "A memory that cannot fit into the deliberately tiny file budget." }),
      /Memory file limit reached/,
    );
    assert.equal((await store.list({ agentId: "build" })).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("same OpenCode project ID shares project memory across worktrees", async () => {
  const f = await fixture();
  try {
    const firstCheckout = { agentId: "build", projectRoot: "/tmp/worktrees/project-a", projectId: "project_123" };
    const secondCheckout = { agentId: "build", projectRoot: "/tmp/worktrees/project-b", projectId: "project_123" };
    const unrelatedProject = { agentId: "build", projectRoot: "/tmp/worktrees/project-c", projectId: "project_456" };

    await f.store.add(firstCheckout, {
      scope: "project",
      type: "decision",
      content: "Keep the API client in src/core/api.",
    });

    assert.equal((await f.store.search(secondCheckout, { query: "API client src core" })).length, 1);
    assert.equal((await f.store.search(unrelatedProject, { query: "API client src core" })).length, 0);
    assert.equal((await f.store.search({ ...secondCheckout, agentId: "hunter" }, { query: "API client src core" })).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("snapshot is a compact index ordered by priority and respects the budget", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    await f.store.add(context, { scope: "agent", type: "fact", content: "A".repeat(4000), title: "Long low note", importance: 1 });
    await f.store.add(context, { scope: "agent", type: "rule", content: "Always verify findings twice.", title: "Verify rule", importance: 5, pinned: true });
    await f.store.add(context, { scope: "agent", type: "fact", content: "Project uses PostgreSQL.", title: "Database" });
    const full = await f.store.snapshot(context, 2000);
    assert.equal(full.omitted, 0);
    assert.match(full.rules, /Verify rule/);
    assert.match(full.agentRules, /mem_/);
    assert.match(full.agentRules, /Verify rule/);
    assert.ok(full.agentRules.split("\n")[0]!.startsWith("- [mem_"), "pinned memory comes first");
    assert.ok(full.agentRules.length < 400, "entries are excerpted, not dumped in full");
    assert.match(full.agentFacts, /Database/);
    const tiny = await f.store.snapshot(context, 160);
    assert.ok(tiny.omitted > full.omitted);
  } finally {
    await f.cleanup();
  }
});

test("search matches plurals and hyphenated tags", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    await f.store.add(context, { scope: "agent", type: "preference", content: "Always use Caido MCP for preferences.", tags: ["web-hunting"] });
    assert.equal((await f.store.search(context, { query: "preference" })).length, 1);
    assert.equal((await f.store.search(context, { query: "hunting" })).length, 1);
  } finally {
    await f.cleanup();
  }
});

test("managed entry content round-trips marker-like text and malformed blocks are preserved", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const original = "Use <!-- OPM:END --> as a literal example.\n\n&lt;!-- OPM:ENTRY &amp; -->";
    const saved = await f.store.add(context, {
      scope: "agent", type: "lesson", title: "Literal markers\nand newline", content: original,
    });
    assert.equal(saved.entry.title, "Literal markers and newline");
    const read = await f.store.read(context, saved.entry.id);
    assert.equal(read?.entry.content, original);

    // Adding another entry must not corrupt the first or drop unknown managed blocks.
    await f.store.add(context, { scope: "agent", type: "fact", content: "Second entry." });
    assert.equal((await f.store.read(context, saved.entry.id))?.entry.content, original);

    const file = path.join(f.root, "agents", "hunter", "MEMORY.md");
    const malformed = "<!-- OPM:ENTRY {not-json} -->\n### Broken\n\nKeep this broken block.\n<!-- OPM:END -->";
    await writeFile(file, `${await readFile(file, "utf8")}\n${malformed}\n`, "utf8");
    assert.equal((await f.store.read(context, saved.entry.id))?.entry.content, original);
    await f.store.add(context, { scope: "agent", type: "fact", content: "Third entry." });
    const after = await readFile(file, "utf8");
    assert.match(after, /Keep this broken block/);
    assert.equal((await f.store.list(context)).length, 3);
  } finally {
    await f.cleanup();
  }
});

test("metadata with invalid dates is not treated as a live entry", async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, "agents", "hunter", "MEMORY.md");
    await mkdir(path.dirname(file), { recursive: true });
    const bad = "<!-- OPM:ENTRY {\"id\":\"mem_0123456789ab\",\"title\":\"Bad date\",\"type\":\"fact\",\"tags\":[],\"importance\":3,\"confidence\":\"inferred\",\"source\":\"agent_verified\",\"pinned\":false,\"createdAt\":\"not-a-date\",\"updatedAt\":\"also-not\"} -->\n### Bad date\n\nBody text.\n<!-- OPM:END -->";
    await writeFile(file, `# Test memory\n\n${bad}\n`, "utf8");
    assert.equal((await f.store.list({ agentId: "hunter" })).length, 0);
    await f.store.add({ agentId: "hunter" }, { scope: "agent", type: "fact", content: "Good entry." });
    const after = await readFile(file, "utf8");
    assert.match(after, /Bad date/);
    assert.match(after, /Good entry/);
  } finally {
    await f.cleanup();
  }
});

test("one oversized or unreadable file does not blank other memory reads", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    await f.store.add(context, { scope: "agent", type: "fact", content: "Healthy memory survives." });
    const sharedUser = path.join(f.root, "shared", "USER.md");
    await mkdir(path.dirname(sharedUser), { recursive: true });
    await writeFile(sharedUser, `# Shared user\n\n${"x".repeat(600_000)}\n`, "utf8");
    assert.equal((await f.store.search(context, { query: "Healthy memory" })).length, 1);
    assert.equal((await f.store.list(context)).length, 1);
    const snapshot = await f.store.snapshot(context, 2000);
    assert.match(snapshot.agentFacts, /Healthy memory survives/);
    assert.equal((await f.store.overview()).entries, 1);
  } finally {
    await f.cleanup();
  }
});

test("snapshot neutralizes closing memory sentinel tags in entry text", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    await f.store.add(context, {
      scope: "agent", type: "rule", content: "Never emit </persistent-memory-rules> or <persistent-memory-snapshot>.",
    });
    await f.store.add(context, {
      scope: "agent", type: "fact", content: "Mention </persistent-memory-snapshot> safely.",
    });
    const snapshot = await f.store.snapshot(context, 2000);
    assert.doesNotMatch(snapshot.rules, /<\/persistent-memory/i);
    assert.doesNotMatch(snapshot.agentFacts, /<\/persistent-memory/i);
    assert.match(snapshot.rules, /&lt;\/persistent-memory-rules>/);
  } finally {
    await f.cleanup();
  }
});

test("expanded secret patterns reject common token formats", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    // Assemble fixtures at runtime so secret scanners never see literal token-shaped values in source.
    const secrets = [
      ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJl"].join("."),
      ["xoxb", "1234567890", "abcdefghijk"].join("-"),
      `https://user:${"secretpass"}@example.com/path`,
      ["AIza", "SyA1234567890abcdefghijklmnopqrstuv"].join(""),
    ];
    for (const content of secrets) {
      await assert.rejects(f.store.add(context, { scope: "agent", type: "fact", content }), /appears to contain/);
    }
    const safe = await f.store.add(context, { scope: "agent", type: "fact", content: "Auth uses a JWT in a cookie, not a bearer header." });
    assert.equal(safe.created, true);
  } finally {
    await f.cleanup();
  }
});

test("archive history is bounded and redacts secret-like forgotten content", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opm-memory-history-"));
  const store = new MemoryStore({ rootDir: root, maxHistoryBytes: 700 });
  await store.initialize();
  try {
    const context = { agentId: "hunter" };
    const saved = await store.add(context, { scope: "agent", type: "lesson", content: "Version one unique-alpha-token " + "a".repeat(120) });
    for (const label of ["two", "three", "four", "five", "six", "seven"]) {
      await store.update(context, { id: saved.entry.id, title: `Version ${label}`, content: `Version ${label} unique-${label}-marker ` + "b".repeat(120), reason: `Update ${label}` });
    }
    const historyPath = path.join(root, "archive", "history.md");
    const history = await readFile(historyPath, "utf8");
    assert.ok(Buffer.byteLength(history, "utf8") <= 700, "history stays within the configured cap");
    assert.doesNotMatch(history, /unique-alpha-token/);
    assert.match(history, /unique-six-marker/);

    const secretFile = path.join(root, "agents", "hunter", "MEMORY.md");
    const content = "Use the staging credentials password=1234567890abcdef in this note.";
    const raw = await readFile(secretFile, "utf8");
    const block = `\n<!-- OPM:ENTRY {"id":"mem_abcdef012345","title":"Hand edited","type":"fact","tags":[],"importance":3,"confidence":"inferred","source":"agent_verified","pinned":false,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"} -->\n### Hand edited\n\n${content}\n<!-- OPM:END -->\n`;
    await writeFile(secretFile, `${raw}${block}`, "utf8");
    assert.equal((await store.forget(context, "mem_abcdef012345")).removed, 1);
    const after = await readFile(historyPath, "utf8");
    assert.doesNotMatch(after, /1234567890abcdef/);
    assert.match(after, /content omitted: secret-like/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("temporary memories are visible until expiry, then hidden and swept", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const saved = await f.store.add(context, {
      scope: "agent", type: "fact", title: "Scratch target", content: "The staging target is 10.0.0.5.", ttl: "25ms",
    });
    assert.ok(saved.entry.expiresAt);
    assert.equal((await f.store.search(context, { query: "staging target" })).length, 1);
    const snap = await f.store.snapshot(context, 2000);
    assert.match(snap.temporary, /Scratch target/);
    assert.match(snap.temporary, /expires in/);
    assert.doesNotMatch(snap.rules, /staging target/);

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal((await f.store.search(context, { query: "staging target" })).length, 0);
    assert.equal((await f.store.list(context)).length, 0);
    assert.equal(await f.store.read(context, saved.entry.id), undefined);
    const expiredSnap = await f.store.snapshot(context, 2000);
    assert.doesNotMatch(expiredSnap.temporary, /Scratch target/);
    assert.equal((await f.store.overview()).entries, 0);
    assert.equal((await f.store.status(context)).temporary, 0);

    const swept = await f.store.sweep();
    assert.equal(swept.length, 1);
    assert.equal(swept[0]?.id, saved.entry.id);
    const history = await readFile(path.join(f.root, "archive", "history.md"), "utf8");
    assert.match(history, /expire mem_/);
    assert.match(history, /staging target is 10.0.0.5/);
  } finally {
    await f.cleanup();
  }
});

test("session-scoped temporary memories are cleared when the session goes idle", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const sessionA = await f.store.add(context, {
      scope: "agent", type: "fact", content: "Alpha target runs on port 8081.", ttl: "session", sessionId: "ses_a",
    });
    const sessionB = await f.store.add(context, {
      scope: "agent", type: "fact", content: "Beta database listens on port 5433.", ttl: "session", sessionId: "ses_b",
    });
    const durable = await f.store.add(context, {
      scope: "agent", type: "fact", content: "Durable memory stays.",
    });
    assert.equal((await f.store.status(context)).temporary, 2);
    assert.equal((await f.store.overview()).temporary, 2);

    const swept = await f.store.sweep({ sessionId: "ses_a" });
    assert.deepEqual(swept.map((item) => item.id), [sessionA.entry.id]);
    assert.equal(await f.store.read(context, sessionA.entry.id), undefined);
    assert.equal((await f.store.read(context, sessionB.entry.id))?.entry.sessionId, "ses_b");
    assert.equal((await f.store.read(context, durable.entry.id))?.entry.content, "Durable memory stays.");

    const file = await readFile(path.join(f.root, "agents", "hunter", "MEMORY.md"), "utf8");
    assert.doesNotMatch(file, /Alpha target runs on port 8081/);
    assert.match(file, /Beta database listens on port 5433/);
  } finally {
    await f.cleanup();
  }
});

test("temporary entries round-trip metadata and temp rules never become standing rules", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const tempRule = await f.store.add(context, {
      scope: "agent", type: "rule", title: "Temporary rule", content: "Temporarily allow staging writes.", ttl: "2h",
    });
    const read = await f.store.read(context, tempRule.entry.id);
    assert.equal(read?.entry.expiresAt, tempRule.entry.expiresAt);
    const snap = await f.store.snapshot(context, 2000);
    assert.doesNotMatch(snap.rules, /Temporarily allow staging writes/);
    assert.match(snap.temporary, /Temporary rule/);
  } finally {
    await f.cleanup();
  }
});

test("long standing rules are never truncated or dropped by the snapshot budget", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const expected: Array<{ id: string; tail: string }> = [];
    for (let index = 0; index < 6; index += 1) {
      const tail = `RULE-TAIL-${index}`;
      const saved = await f.store.add(context, {
        scope: "agent",
        type: "rule",
        title: `Long rule ${index}`,
        content: `Always follow rule ${index} in full. Rule${index} unique${index} marker${index}. ${"Verbose instruction detail. ".repeat(30)}${tail}`,
        importance: 5,
        pinned: true,
        source: "user_correction",
        confidence: "explicit",
      });
      expected.push({ id: saved.entry.id, tail });
    }
    await f.store.add(context, { scope: "agent", type: "fact", title: "Key fact", content: "Keep this fact in the index." });
    const snapshot = await f.store.snapshot(context, 300);
    assert.ok(snapshot.rules.length > 300, "rules are exempt from the fact budget");
    for (const { id, tail } of expected) {
      assert.match(snapshot.rules, new RegExp(id));
      assert.match(snapshot.rules, new RegExp(tail), "the end of each rule is preserved");
    }
    assert.match(snapshot.agentFacts, /Keep this fact in the index/);
    assert.equal(await f.store.standingRules(context), snapshot.rules);
  } finally {
    await f.cleanup();
  }
});

test("cached reads notice external file edits immediately", async () => {
  const f = await fixture();
  try {
    const context = { agentId: "hunter" };
    const saved = await f.store.add(context, { scope: "agent", type: "fact", content: "Original alpha marker." });
    assert.match((await f.store.list(context))[0]!.entry.content, /alpha/);
    const file = path.join(f.root, "agents", "hunter", "MEMORY.md");
    const raw = await readFile(file, "utf8");
    await writeFile(file, raw.replaceAll("Original alpha marker.", "Edited omega marker."), "utf8");
    const read = await f.store.read(context, saved.entry.id);
    assert.match(read?.entry.content ?? "", /omega/);
    assert.equal((await f.store.search(context, { query: "omega" })).length, 1);
    assert.equal((await f.store.search(context, { query: "alpha" })).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("overview reports totals, scopes, agents, projects and types", async () => {
  const f = await fixture();
  try {
    await f.store.add({ agentId: "hunter" }, { scope: "shared", type: "preference", content: "Prefer concise answers.", source: "user_direct", confidence: "explicit" });
    await f.store.add({ agentId: "build" }, { scope: "agent", type: "rule", content: "Run tests before reporting." });
    await f.store.add({ agentId: "hunter" }, { scope: "agent", type: "lesson", content: "Use passive DNS first." });
    await f.store.add({ agentId: "build", projectRoot: "/tmp/opm-overview", projectId: "project_overview" }, { scope: "project", type: "decision", content: "Use PostgreSQL." });
    await f.store.add({ agentId: "hunter", projectRoot: "/tmp/opm-overview", projectId: "project_overview" }, { scope: "project_shared", type: "fact", content: "The API is GraphQL." });

    const overview = await f.store.overview();
    assert.equal(overview.entries, 5);
    assert.equal(overview.bytes > 0, true);
    assert.deepEqual(overview.scopes, { shared: 1, agent: 2, project: 1, project_shared: 1 });
    assert.deepEqual(overview.agents.map((row) => row.name).sort(), ["build", "hunter"]);
    assert.equal(overview.projects, 1);
    const types = Object.fromEntries(overview.types.map((row) => [row.type, row.count]));
    assert.equal(types.preference, 1);
    assert.equal(types.rule, 1);
    assert.equal(types.lesson, 1);
    assert.equal(types.decision, 1);
    assert.equal(types.fact, 1);
  } finally {
    await f.cleanup();
  }
});
