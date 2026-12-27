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

test("plugin tool saves rules and shared entries as active immediately", async () => {
  const f = await pluginFixture();
  try {
    const rule = await f.call({ action: "add", type: "rule", content: "Never deploy on Fridays." });
    assert.match(rule.content, /Saved mem_/);
    assert.equal((await f.store.listPending()).length, 0);
    assert.match((await f.call({ action: "search", query: "deploy Fridays" })).content, /deploy on Fridays/);

    const fact = await f.call({ action: "add", type: "fact", content: "The API uses PostgreSQL." });
    assert.match(fact.content, /Saved mem_/);
    assert.match((await f.call({ action: "search", query: "PostgreSQL" })).content, /PostgreSQL/);

    const shared = await f.call({
      action: "add", scope: "shared", type: "fact", source: "user_direct", content: "Shared API convention.",
    });
    assert.match(shared.content, /Saved mem_/);
    assert.equal((await f.store.listPending()).length, 0);
    assert.match((await f.call({ action: "search", query: "Shared API convention" })).content, /Shared API convention/);

    const ruleId = rule.content.match(/mem_[a-f0-9]{12}/)?.[0];
    assert.ok(ruleId);
    const demoted = await f.call({ action: "update", id: ruleId, type: "fact" });
    assert.match(demoted.content, /Updated mem_/);
    assert.equal((await f.store.read({ agentId: "hunter" }, ruleId))?.entry.status, "active");

    const secondRule = await f.call({ action: "add", type: "rule", content: "Always run tests before reporting." });
    assert.match(secondRule.content, /Saved mem_/);
    const secondRuleId = secondRule.content.match(/mem_[a-f0-9]{12}/)?.[0];
    assert.ok(secondRuleId);
    const pinned = await f.call({ action: "pin", id: secondRuleId, pinned: true });
    assert.match(pinned.content, /pinned\./);
    assert.equal((await f.store.read({ agentId: "hunter" }, secondRuleId))?.entry.status, "active");
    assert.equal((await f.store.listPending()).length, 0);
  } finally {
    await f.cleanup();
  }
});

test("plugin prompt hook auto-saves directives as active and announces them", async () => {
  const f = await pluginFixture();
  try {
    const prompt = f.hooks.prompt;
    assert.ok(prompt, "prompt hook is registered");
    await prompt({ sessionID: "session_1", prompt: { text: "!remember Never commit generated files. I prefer short answers." } });
    assert.equal((await f.store.listPending()).length, 0);
    const entries = await f.store.list({ agentId: "hunter" });
    assert.ok(entries.some((item) => item.entry.type === "rule" || item.entry.type === "correction"));
    assert.ok(entries.some((item) => item.entry.type === "preference"));
    assert.ok(entries.every((item) => item.entry.status === "active"));

    await prompt({ sessionID: "session_1", prompt: { text: "Never " + "repeat the same long paragraph ".repeat(30) } });
    assert.equal((await f.store.list({ agentId: "hunter" })).length, 2);

    const step = f.hooks["experimental.step"];
    assert.ok(step, "step hook is registered");
    const messages: Array<{ text: string; description?: string }> = [];
    await step({ sessionID: "session_1", first: true, messages });
    const notice = messages.find((message) => message.description === "memory auto-save notice");
    assert.ok(notice);
    assert.match(notice.text, /Automatically remembered/);
    assert.match(notice.text, /remembered this in persistent memory/);
    assert.doesNotMatch(notice.text, /pending|review|approval/i);
  } finally {
    await f.cleanup();
  }
});
