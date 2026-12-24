import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { MemoryStore } from "../src/memory-store.ts";
import { captureRuleFromPrompt, looksLikeStandingRule } from "../src/rules.ts";

test("explicit never/remember directives are captured as standing rules", () => {
  const captured = captureRuleFromPrompt("Don't do this again, never ever, and remember this: stop editing generated files.");
  assert.ok(captured);
  assert.equal(captured.type, "correction");
  assert.match(captured.content, /generated files/);

  const rule = captureRuleFromPrompt("Always use the existing helper instead of a new wrapper.");
  assert.ok(rule);
  assert.equal(rule.type, "rule");
});

test("ordinary questions and chit-chat are not captured as rules", () => {
  assert.equal(captureRuleFromPrompt("Why does this test always fail?"), undefined);
  assert.equal(captureRuleFromPrompt("Never mind, I found the file."), undefined);
  assert.equal(captureRuleFromPrompt("What should I do next?"), undefined);
  assert.equal(looksLikeStandingRule(""), false);
});

test("long prompts are ignored unless explicitly prefixed with !remember", () => {
  const long = "Never " + "repeat the same long paragraph ".repeat(30);
  assert.equal(captureRuleFromPrompt(long), undefined);
  const explicit = captureRuleFromPrompt(`!remember ${long}`);
  assert.ok(explicit);
  assert.equal(explicit.type, "rule");
  assert.match(explicit.content, /repeat the same long paragraph/);
  assert.equal(captureRuleFromPrompt("!remember"), undefined);
});

test("snapshot puts standing rules first with full text and keeps them out of fact groups", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "opm-rules-test-"));
  const store = new MemoryStore({ rootDir: root });
  await store.initialize();
  try {
    const context = { agentId: "build" };
    await store.add(context, {
      scope: "agent", type: "rule", title: "No generated edits",
      content: "Never edit files in the dist folder; rebuild them instead so the change survives.",
      importance: 5, pinned: true, source: "user_correction", confidence: "explicit",
    });
    for (let index = 0; index < 5; index += 1) {
      await store.add(context, {
        scope: "agent", type: "fact", title: `Fact ${index}`,
        content: "A long ordinary fact ".repeat(20), importance: 4, pinned: true,
      });
    }
    const snapshot = await store.snapshot(context, 900);
    assert.match(snapshot.rules, /Never edit files in the dist folder; rebuild them instead so the change survives\./);
    assert.match(snapshot.agentRules, /No generated edits/);
    assert.doesNotMatch(snapshot.rules, /A long ordinary fact/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
