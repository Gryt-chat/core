import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { challengeHostMatches } from "./challengeHost.ts";

describe("challengeHostMatches", () => {
  it("matches the dialled host, ignoring case and a trailing dot", () => {
    assert.ok(challengeHostMatches("chat.example.com", "CHAT.example.com."));
    assert.ok(challengeHostMatches("localhost:5001", "localhost:5001"));
    assert.ok(challengeHostMatches("[::1]:5001", "[::1]:5001"));
  });

  it("refuses another host or another port", () => {
    assert.ok(!challengeHostMatches("chat.example.com", "other.example.com"));
    assert.ok(!challengeHostMatches("localhost:5001", "localhost:5002"));
  });

  it("never matches an empty host", () => {
    assert.ok(!challengeHostMatches("", ""));
    assert.ok(!challengeHostMatches("chat.example.com", ""));
  });
});
