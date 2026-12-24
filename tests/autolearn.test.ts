import assert from "node:assert/strict";
import test from "node:test";
import { extractLearnings, isProjectScopedLearning } from "../src/autolearn.ts";

test("durable user-stated knowledge is extracted for auto-save", () => {
  const preference = extractLearnings("I prefer short answers and plain Markdown.");
  assert.equal(preference.length, 1);
  assert.equal(preference[0]?.type, "preference");

  const fact = extractLearnings("FYI this project uses PostgreSQL and Drizzle for the database.");
  assert.equal(fact[0]?.type, "fact");
  assert.equal(isProjectScopedLearning(fact[0]!.content), true);

  const decision = extractLearnings("We decided to keep the API client in src/core/api.");
  assert.equal(decision[0]?.type, "decision");
});

test("questions, transient notes and rule prompts are not auto-learned as facts", () => {
  assert.deepEqual(extractLearnings("Why do we use PostgreSQL here?"), []);
  assert.deepEqual(extractLearnings("We use a temporary mock right now for this test."), []);
  assert.deepEqual(extractLearnings("Remember this: never edit generated files."), []);
  assert.deepEqual(extractLearnings("What should I do next?"), []);
});

test("auto-learn capture ignores long prose unless prefixed with !remember", () => {
  assert.deepEqual(extractLearnings("I prefer " + "very long prose ".repeat(40)), []);
  const explicit = extractLearnings("!remember I prefer short answers.");
  assert.equal(explicit.length, 1);
  assert.equal(explicit[0]?.type, "preference");
});
