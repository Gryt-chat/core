import { base64UrlDecode, jwkThumbprint } from "@gryt/crypto";
import { p256 } from "@noble/curves/nist.js";

/* The `server:identify` proof check, trust on first use like SSH. Stateless: the caller
   passes in whatever it has pinned for this address and stores the decision itself. */

export interface ServerProofJwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
}

export type ServerProofFailure =
  | { reason: "malformed"; detail: string }
  | { reason: "expired"; detail: string }
  | { reason: "nonce_mismatch"; detail: string }
  | { reason: "bad_signature"; detail: string }
  | { reason: "proof_withdrawn"; detail: string; expectedKeyId: string }
  | { reason: "key_mismatch"; detail: string; expectedKeyId: string; presentedKeyId: string };

export type ServerProofDecision =
  | { action: "trusted"; keyId: string }
  | { action: "pin"; keyId: string; jwk: ServerProofJwk }
  | { action: "unauthenticated" }
  | { action: "block"; failure: ServerProofFailure };

interface ParsedProof {
  keyId: string;
  jwk: ServerProofJwk;
  nonce: string;
  signingInput: string;
  signature: Uint8Array;
}

type P256Verify = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean | null;

const utf8 = (s: string) => new TextEncoder().encode(s);

function parseProof(proof: string): ParsedProof | ServerProofFailure {
  const parts = proof.split(".");
  if (parts.length !== 3) return { reason: "malformed", detail: "Not a three-part JWT" };

  let header: { alg?: string; kid?: string; jwk?: ServerProofJwk };
  let payload: { nonce?: string; iss?: string; exp?: number };
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
  } catch (e) {
    return { reason: "malformed", detail: `Undecodable JWT: ${String(e)}` };
  }

  // Never let the token pick its own algorithm; "none" is the classic attack.
  if (header.alg !== "ES256") return { reason: "malformed", detail: `Unexpected alg "${header.alg}"` };
  if (!header.jwk) return { reason: "malformed", detail: "Proof carries no key" };
  if (typeof payload.nonce !== "string") return { reason: "malformed", detail: "Proof carries no nonce" };

  let keyId: string;
  try {
    keyId = jwkThumbprint(header.jwk);
  } catch (e) {
    return { reason: "malformed", detail: String(e) };
  }
  if (header.kid && header.kid !== keyId) return { reason: "malformed", detail: "Header kid does not match the key" };
  if (payload.iss && payload.iss !== keyId) return { reason: "malformed", detail: "Issuer does not match the key" };
  if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) {
    return { reason: "expired", detail: "Proof has expired" };
  }

  return {
    keyId,
    jwk: header.jwk,
    nonce: payload.nonce,
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: base64UrlDecode(parts[2]),
  };
}

function verifies(signingInput: string, signature: Uint8Array, jwk: ServerProofJwk, verify?: P256Verify): boolean {
  try {
    const x = base64UrlDecode(jwk.x);
    const y = base64UrlDecode(jwk.y);
    if (x.length !== 32 || y.length !== 32) return false;
    const point = new Uint8Array(65);
    point[0] = 0x04;
    point.set(x, 1);
    point.set(y, 33);
    const message = utf8(signingInput);
    if (verify?.(point, message, signature) === true) return true;
    return p256.verify(signature, message, point, { prehash: true, lowS: false });
  } catch {
    return false;
  }
}

/** Whether to go on talking to whatever answered. Writes nothing; the caller applies the decision. */
export function evaluateServerProof(args: {
  proof: string | undefined;
  sentNonce: string;
  pinned: { keyId: string; jwk: ServerProofJwk } | null;
  /** An OS ES256 check, for Hermes. Only `true` counts; anything else falls back to noble. */
  verify?: P256Verify;
}): ServerProofDecision {
  const { proof, sentNonce, pinned, verify } = args;

  if (!proof) {
    if (pinned) {
      return {
        action: "block",
        failure: {
          reason: "proof_withdrawn",
          detail: "This address proved its identity before and no longer does.",
          expectedKeyId: pinned.keyId,
        },
      };
    }
    return { action: "unauthenticated" };
  }

  const parsed = parseProof(proof);
  if ("reason" in parsed) return { action: "block", failure: parsed };

  if (parsed.nonce !== sentNonce) {
    return { action: "block", failure: { reason: "nonce_mismatch", detail: "Proof answers a different challenge." } };
  }

  if (pinned && pinned.keyId !== parsed.keyId) {
    return {
      action: "block",
      failure: {
        reason: "key_mismatch",
        detail: "A different server is answering at this address.",
        expectedKeyId: pinned.keyId,
        presentedKeyId: parsed.keyId,
      },
    };
  }

  if (pinned) {
    if (!verifies(parsed.signingInput, parsed.signature, pinned.jwk, verify)) {
      return { action: "block", failure: { reason: "bad_signature", detail: "Proof does not verify against the pinned key." } };
    }
    return { action: "trusted", keyId: parsed.keyId };
  }

  if (!verifies(parsed.signingInput, parsed.signature, parsed.jwk, verify)) {
    return { action: "block", failure: { reason: "bad_signature", detail: "Proof is not self-consistent." } };
  }
  return { action: "pin", keyId: parsed.keyId, jwk: parsed.jwk };
}
