import assert from "node:assert/strict";
import test from "node:test";
import { extractTempRequest, formatExpiry, parseTtl } from "../src/temporary.ts";

test("ttl parses durations, clamps the maximum and understands session scope", () => {
  assert.deepEqual(parseTtl("30m"), { kind: "duration", ms: 1_800_000 });
  assert.deepEqual(parseTtl("2h"), { kind: "duration", ms: 7_200_000 });
  assert.deepEqual(parseTtl("500ms"), { kind: "duration", ms: 500 });
  assert.deepEqual(parseTtl("session"), { kind: "session" });
  assert.deepEqual(parseTtl("task"), { kind: "session" });
  const clamped = parseTtl("99w");
  assert.equal(clamped?.kind, "duration");
  assert.equal(clamped?.kind === "duration" ? clamped.ms : 0, 30 * 24 * 60 * 60 * 1000);
  assert.equal(parseTtl("eventually"), undefined);
  assert.equal(parseTtl("0m"), undefined);
  assert.equal(parseTtl(""), undefined);
});

test("temporary prompts are recognized in command and natural forms", () => {
  const bang = extractTempRequest("!temp Remember the staging host is 10.0.0.5.");
  assert.equal(bang?.content, "Remember the staging host is 10.0.0.5.");
  assert.equal(bang?.sessionScoped, false);

  const timed = extractTempRequest("!temp 2h: The canary token is in the URL.");
  assert.equal(timed?.ttl, "2h");
  assert.equal(timed?.content, "The canary token is in the URL.");

  const session = extractTempRequest("!temp session: Current test account is alice@example.com.");
  assert.equal(session?.ttl, "session");
  assert.equal(session?.sessionScoped, true);

  const natural = extractTempRequest("Save this for temp memory: the admin bot visits only localhost.");
  assert.match(natural?.content ?? "", /admin bot visits/);
  assert.equal(natural?.sessionScoped, false);

  const scoped = extractTempRequest("Remember this temporarily for this task: don't touch port 8080.");
  assert.equal(scoped?.sessionScoped, true);
  assert.match(scoped?.content ?? "", /port 8080/);

  assert.equal(extractTempRequest("Save this fact permanently: we use PostgreSQL."), undefined);
  assert.equal(extractTempRequest("!remember Never deploy on Fridays."), undefined);
});

test("expiry formatting is human readable", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  assert.equal(formatExpiry("2025-12-31T23:59:00.000Z", now), "expired");
  assert.equal(formatExpiry("2026-01-01T00:00:30.000Z", now), "30s");
  assert.equal(formatExpiry("2026-01-01T00:30:00.000Z", now), "30m");
  assert.equal(formatExpiry("2026-01-01T02:00:00.000Z", now), "2h");
  assert.equal(formatExpiry("2026-01-03T00:00:00.000Z", now), "2d");
});
