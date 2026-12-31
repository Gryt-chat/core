import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";

import { base64Url, base64UrlDecode, jwkThumbprint } from "@gryt/crypto";
import { p256 } from "@noble/curves/nist.js";

import { evaluateServerProof, type ServerProofJwk } from "./serverProof.ts";

// A proof captured from a real server. Its exp is 60 s, so the clock is pinned to its iat.
const PROOF = "eyJhbGciOiJFUzI1NiIsImtpZCI6Ik1GUkZHY1U2S1NxZFhsQi1BLW5XbnJ4b1NlTUpaLWI3Znp0U3drUHB4b0kiLCJqd2siOnsia3R5IjoiRUMiLCJ4IjoienF2YTZFYmNBY00wS1BPMjdsX3Z0NjF6Z3AwQzdyRlB0STdoR0Y4RXJ3MCIsInkiOiJFbWJ1S2toVlpaTEU4V01TeWIwSkVHTXZoTHpZSjVHZ0V5b284UmxUVmxJIiwiY3J2IjoiUC0yNTYiLCJ1c2UiOiJzaWciLCJhbGciOiJFUzI1NiIsImtpZCI6Ik1GUkZHY1U2S1NxZFhsQi1BLW5XbnJ4b1NlTUpaLWI3Znp0U3drUHB4b0kifX0.eyJub25jZSI6ImZpeGVkLXRlc3Qtbm9uY2UiLCJpc3MiOiJNRlJGR2NVNktTcWRYbEItQS1uV25yeG9TZU1KWi1iN2Z6dFN3a1BweG9JIiwiaWF0IjoxNzg3MzAwNDcxLCJleHAiOjE3ODczMDA1MzF9.L8C9jUEqr3ouMM4U4cgUFn6CLuDknqvZdlMF98xCuegb6vbI0aN35Qt9ghT7_5dHNctECiyJWO2zcbRCaY-7uQ";
const NONCE = "fixed-test-nonce";

const part = (i: number) => JSON.parse(new TextDecoder().decode(base64UrlDecode(PROOF.split(".")[i])));
const jwk = (): ServerProofJwk => part(0).jwk;
const keyId = () => jwkThumbprint(jwk());

const utf8 = (s: string) => new TextEncoder().encode(s);
const encode = (value: object) => base64Url(utf8(JSON.stringify(value)));

function serverKey(seed: number) {
  const privateKey = new Uint8Array(32).fill(seed);
  const point = p256.getPublicKey(privateKey, false);
  const publicJwk = { kty: "EC", crv: "P-256", x: base64Url(point.slice(1, 33)), y: base64Url(point.slice(33)) };
  return { privateKey, publicJwk, keyId: jwkThumbprint(publicJwk) };
}

const sign = (signingInput: string, privateKey: Uint8Array) => base64Url(p256.sign(utf8(signingInput), privateKey, { prehash: true }));

function makeProof(key: ReturnType<typeof serverKey>, header: { kid?: string } = {}): string {
  const signingInput = `${encode({ alg: "ES256", typ: "JWT", kid: key.keyId, jwk: key.publicJwk, ...header })}.${encode({ nonce: NONCE })}`;
  return `${signingInput}.${sign(signingInput, key.privateKey)}`;
}

const reason = (decision: ReturnType<typeof evaluateServerProof>) => decision.action === "block" && decision.failure.reason;
const TAMPERED = PROOF.slice(0, -2) + (PROOF.endsWith("uQ") ? "vQ" : "uQ");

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

  it('refuses alg "none"', () => {
    const key = serverKey(1);
    const proof = `${encode({ alg: "none", jwk: key.publicJwk })}.${encode({ nonce: NONCE })}.`;
    assert.equal(reason(evaluateServerProof({ proof, sentNonce: NONCE, pinned: null })), "malformed");
  });

  it("refuses a kid that disagrees with the key it ships", () => {
    const proof = makeProof(serverKey(1), { kid: serverKey(2).keyId });
    assert.equal(reason(evaluateServerProof({ proof, sentNonce: NONCE, pinned: null })), "malformed");
  });

  it("refuses something that is not a JWT", () => {
    assert.equal(reason(evaluateServerProof({ proof: "not-a-jwt", sentNonce: NONCE, pinned: null })), "malformed");
  });

  it("checks against the pinned key rather than the one the proof carried", () => {
    const key = serverKey(1);
    const proof = makeProof(key);
    assert.equal(evaluateServerProof({ proof, sentNonce: NONCE, pinned: null }).action, "pin");
    const pinned = { keyId: key.keyId, jwk: serverKey(3).publicJwk };
    assert.equal(reason(evaluateServerProof({ proof, sentNonce: NONCE, pinned })), "bad_signature");
  });

  it("trusts a pin that went through JSON, as storage does it", () => {
    const pinned = JSON.parse(JSON.stringify({ keyId: keyId(), jwk: jwk() }));
    assert.deepEqual(evaluateServerProof({ proof: PROOF, sentNonce: NONCE, pinned }), { action: "trusted", keyId: keyId() });
  });

  it("takes a verifier's true without asking noble", () => {
    const calls: Uint8Array[][] = [];
    const verify = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => {
      calls.push([publicKey, message, signature]);
      return true;
    };
    const decision = evaluateServerProof({ proof: TAMPERED, sentNonce: NONCE, pinned: null, verify });
    assert.deepEqual(decision, { action: "pin", keyId: keyId(), jwk: jwk() });
    const [h, b, s] = TAMPERED.split(".");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0].length, 65);
    assert.equal(calls[0][0][0], 0x04);
    assert.deepEqual(calls[0][1], utf8(`${h}.${b}`));
    assert.deepEqual(calls[0][2], base64UrlDecode(s));
  });

  it("falls back to noble when the verifier says null or false", () => {
    for (const answer of [null, false]) {
      const verify = () => answer;
      assert.equal(evaluateServerProof({ proof: PROOF, sentNonce: NONCE, pinned: null, verify }).action, "pin");
      assert.equal(reason(evaluateServerProof({ proof: TAMPERED, sentNonce: NONCE, pinned: null, verify })), "bad_signature");
    }
  });

  it("refuses a tampered signature and an expired proof", () => {
    const bad = evaluateServerProof({ proof: TAMPERED, sentNonce: NONCE, pinned: null });
    assert.equal(bad.action === "block" && bad.failure.reason, "bad_signature");
    mock.timers.tick(61_000);
    const old = evaluateServerProof({ proof: PROOF, sentNonce: NONCE, pinned: null });
    assert.equal(old.action === "block" && old.failure.reason, "expired");
  });
});
