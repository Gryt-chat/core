import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";

import { base64UrlDecode, jwkThumbprint } from "@gryt/crypto";

import { evaluateServerProof, type ServerProofJwk } from "./serverProof.ts";

// A proof captured from a real server. Its exp is 60 s, so the clock is pinned to its iat.
const PROOF = "eyJhbGciOiJFUzI1NiIsImtpZCI6Ik1GUkZHY1U2S1NxZFhsQi1BLW5XbnJ4b1NlTUpaLWI3Znp0U3drUHB4b0kiLCJqd2siOnsia3R5IjoiRUMiLCJ4IjoienF2YTZFYmNBY00wS1BPMjdsX3Z0NjF6Z3AwQzdyRlB0STdoR0Y4RXJ3MCIsInkiOiJFbWJ1S2toVlpaTEU4V01TeWIwSkVHTXZoTHpZSjVHZ0V5b284UmxUVmxJIiwiY3J2IjoiUC0yNTYiLCJ1c2UiOiJzaWciLCJhbGciOiJFUzI1NiIsImtpZCI6Ik1GUkZHY1U2S1NxZFhsQi1BLW5XbnJ4b1NlTUpaLWI3Znp0U3drUHB4b0kifX0.eyJub25jZSI6ImZpeGVkLXRlc3Qtbm9uY2UiLCJpc3MiOiJNRlJGR2NVNktTcWRYbEItQS1uV25yeG9TZU1KWi1iN2Z6dFN3a1BweG9JIiwiaWF0IjoxNzg3MzAwNDcxLCJleHAiOjE3ODczMDA1MzF9.L8C9jUEqr3ouMM4U4cgUFn6CLuDknqvZdlMF98xCuegb6vbI0aN35Qt9ghT7_5dHNctECiyJWO2zcbRCaY-7uQ";
const NONCE = "fixed-test-nonce";

const part = (i: number) => JSON.parse(new TextDecoder().decode(base64UrlDecode(PROOF.split(".")[i])));
const jwk = (): ServerProofJwk => part(0).jwk;
const keyId = () => jwkThumbprint(jwk());

describe("evaluateServerProof", () => {
  before(() => mock.timers.enable({ apis: ["Date"], now: part(1).iat * 1000 }));
  after(() => mock.timers.reset());

  it("pins a real server's proof on first sight", () => {
    assert.deepEqual(evaluateServerProof({ proof: PROOF, sentNonce: NONCE, pinned: null }), {
      action: "pin",
      keyId: keyId(),
      jwk: jwk(),
    });
  });

  it("trusts it against its own pin, holding only the four members it needs", () => {
    const { kty, crv, x, y } = jwk();
    const decision = evaluateServerProof({ proof: PROOF, sentNonce: NONCE, pinned: { keyId: keyId(), jwk: { kty, crv, x, y } } });
    assert.deepEqual(decision, { action: "trusted", keyId: keyId() });
  });

  it("refuses a proof over another nonce", () => {
    const decision = evaluateServerProof({ proof: PROOF, sentNonce: "another", pinned: null });
    assert.equal(decision.action === "block" && decision.failure.reason, "nonce_mismatch");
  });

  it("refuses a different key at a pinned address, and a proof that stops coming", () => {
    const pinned = { keyId: "kM", jwk: jwk() };
    const moved = evaluateServerProof({ proof: PROOF, sentNonce: NONCE, pinned });
    assert.equal(moved.action === "block" && moved.failure.reason, "key_mismatch");
    const withdrawn = evaluateServerProof({ proof: undefined, sentNonce: NONCE, pinned });
    assert.equal(withdrawn.action === "block" && withdrawn.failure.reason, "proof_withdrawn");
  });

  it("lets an older server with no proof through unpinned", () => {
    assert.deepEqual(evaluateServerProof({ proof: undefined, sentNonce: NONCE, pinned: null }), { action: "unauthenticated" });
  });

  it("refuses a tampered signature and an expired proof", () => {
    const tampered = PROOF.slice(0, -2) + (PROOF.endsWith("uQ") ? "vQ" : "uQ");
    const bad = evaluateServerProof({ proof: tampered, sentNonce: NONCE, pinned: null });
    assert.equal(bad.action === "block" && bad.failure.reason, "bad_signature");
    mock.timers.tick(61_000);
    const old = evaluateServerProof({ proof: PROOF, sentNonce: NONCE, pinned: null });
    assert.equal(old.action === "block" && old.failure.reason, "expired");
  });
});
