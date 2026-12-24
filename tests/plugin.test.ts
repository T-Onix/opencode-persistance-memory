import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import plugin from "../src/index.ts";
import { MemoryStore } from "../src/memory-store.ts";

type Hook = (event: Record<string, unknown>) => Promise<void> | void;
type ToolExecute = (input: unknown, context: { sessionID: string; agent: string }) => Promise<{ content: string }>;

async function pluginFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "opm-plugin-test-"));
  const hooks: Record<string, Hook> = {};
  const tools: Record<string, ToolExecute> = {};
  const context = {
    options: { enabled: true, autoLearn: true, projectMemory: false, memoryDir: root },
    location: { directory: "/tmp/opm-plugin-project", project: { canonical: "/tmp/opm-plugin-project", directory: "/tmp/opm-plugin-project", id: "project_1" } },
    session: {
      get: async () => ({ agent: "hunter", location: { directory: "/tmp/opm-plugin-project" }, projectID: "project_1" }),
      hook: async (name: string, handler: Hook) => {
        hooks[name] = handler;
      },
    },
    tool: {
      transform: async (callback: (editor: {
        namespace: (input: { name: string; description: string }) => void;
        add: (definition: { name: string; execute: ToolExecute }) => void;
      }) => void) => {
        callback({
          namespace: () => {},
          add: (definition) => {
            tools[definition.name] = definition.execute;
          },
        });
      },
    },
  } as unknown as Parameters<typeof plugin.setup>[0];
  await plugin.setup(context);
  const store = new MemoryStore({ rootDir: root });
  await store.initialize();
  const call = (input: Record<string, unknown>) => {
    const execute = tools.memory;
    assert.ok(execute, "memory tool is registered");
    return execute(input, { sessionID: "session_1", agent: "hunter" });
  };
  return { store, hooks, call, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("plugin tool queues rules, shared entries, rule type changes and rule pins for review", async () => {
  const f = await pluginFixture();
  try {
    const rule = await f.call({ action: "add", type: "rule", content: "Never deploy on Fridays." });
    assert.match(rule.content, /Queued/);
    assert.equal((await f.store.listPending()).length, 1);
    assert.match((await f.call({ action: "search", query: "deploy Fridays" })).content, /No memories saved/);

    const fact = await f.call({ action: "add", type: "fact", content: "The API uses PostgreSQL." });
    assert.match(fact.content, /Saved mem_/);
    assert.match((await f.call({ action: "search", query: "PostgreSQL" })).content, /PostgreSQL/);

    const shared = await f.call({
      action: "add", scope: "shared", type: "fact", source: "user_direct", content: "Shared API convention.",
    });
    assert.match(shared.content, /Queued/);
    assert.equal((await f.store.listPending()).length, 2);

    const pendingRule = (await f.store.listPending()).find((item) => item.entry.type === "rule");
    assert.ok(pendingRule);
    assert.equal(await f.store.moderate(pendingRule.filePath, pendingRule.entry.id, "active"), true);
    const demoted = await f.call({ action: "update", id: pendingRule.entry.id, type: "fact" });
    assert.match(demoted.content, /queued for required user review/);
    const demotedPending = (await f.store.listPending()).find((item) => item.entry.id === pendingRule.entry.id);
    assert.ok(demotedPending);
    assert.equal(await f.store.moderate(demotedPending.filePath, demotedPending.entry.id, "rejected"), true);

    const secondRule = await f.call({ action: "add", type: "rule", content: "Always run tests before reporting." });
    assert.match(secondRule.content, /Queued/);
    const fresh = (await f.store.listPending()).find((item) => item.entry.content === "Always run tests before reporting.");
    assert.ok(fresh);
    assert.equal(await f.store.moderate(fresh.filePath, fresh.entry.id, "active"), true);
    const pinned = await f.call({ action: "pin", id: fresh.entry.id, pinned: true });
    assert.match(pinned.content, /queued for required user review/);
    assert.ok((await f.store.listPending()).some((item) => item.entry.id === fresh.entry.id));
  } finally {
    await f.cleanup();
  }
});

test("plugin prompt hook queues explicit mixed directives as pending without dropping the rule", async () => {
  const f = await pluginFixture();
  try {
    const prompt = f.hooks.prompt;
    assert.ok(prompt, "prompt hook is registered");
    await prompt({ sessionID: "session_1", prompt: { text: "!remember Never commit generated files. I prefer short answers." } });
    const pending = await f.store.listPending();
    assert.ok(pending.some((item) => item.entry.type === "rule"));
    assert.ok(pending.some((item) => item.entry.type === "preference"));

    await prompt({ sessionID: "session_1", prompt: { text: "Never " + "repeat the same long paragraph ".repeat(30) } });
    assert.equal((await f.store.listPending()).length, 2);
  } finally {
    await f.cleanup();
  }
});
