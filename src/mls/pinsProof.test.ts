import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  asIdentityScope,
  deriveDmKeyPair,
  derivePersonKeyPair,
  evaluateMemberKeys,
  type PeerPin,
  type PeerPinStore,
  signDmKeyBinding,
  signPersonKeyBinding,
} from "@gryt/crypto";

import { mlsPinsFromPeerPins } from "./pins.ts";

const SCOPE = asIdentityScope("srv:pins");
const seedOf = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (i * n + n) % 251);
const BOB = derivePersonKeyPair(seedOf(7), SCOPE);

async function bobsBindings(proven: boolean) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const identity = { identityPrivateKey: pair.privateKey, identityPublicJwk: await crypto.subtle.exportKey("jwk", pair.publicKey), scope: SCOPE };
  const dm = deriveDmKeyPair(seedOf(7), SCOPE);
  return {
    dmKeyBinding: await signDmKeyBinding({ ...identity, dmPublicKey: dm.publicKey, ...(proven ? { serverUserId: "bob", dmPrivateKey: dm.privateKey } : {}) }),
    personKeyBinding: await signPersonKeyBinding({ ...identity, personPublicKey: BOB.publicKey, ...(proven ? { serverUserId: "bob", personPrivateKey: BOB.privateKey } : {}) }),
  };
}

async function setup(members: { serverUserId: string; dmKeyBinding: string; personKeyBinding: string }[], listed: string[], requireProof = false) {
  let pins: Record<string, PeerPin> = {};
  const store: PeerPinStore = { read: () => pins, write: (next) => (pins = next) };
  await evaluateMemberKeys({ store, scope: SCOPE, ownKey: null, members, myServerUserId: "me" });
  return mlsPinsFromPeerPins({
    store,
    scope: SCOPE,
    serverUserId: "me",
    ownPersonKey: derivePersonKeyPair(seedOf(3), SCOPE).publicKey,
    membersOf: () => ["me", ...listed],
    seen: { has: () => false, add: () => {} },
    requireProof,
  });
}

const certificate = { scope: SCOPE, personPublicKey: BOB.publicKey } as Parameters<ReturnType<NonNullable<ReturnType<typeof mlsPinsFromPeerPins>["trustFor"]>>>[0];

describe("person key pins and proof of possession (GRYT-2689)", () => {
  it("files Bob's leaves under Bob", async () => {
    const pins = await setup([{ serverUserId: "bob", ...(await bobsBindings(true)) }], ["bob"], true);
    assert.equal(await pins.personOf("dm", BOB.publicKey), "bob");
    assert.equal(await pins.trustFor?.("dm")(certificate), true);
  });

  it("never files them under a phantom given Bob's bindings, with Bob dropped from the list", async () => {
    const bob = await bobsBindings(true);
    const pins = await setup([{ serverUserId: "bob", ...bob }, { serverUserId: "phantom", ...bob }], ["phantom"]);
    assert.equal(await pins.personOf("dm", BOB.publicKey), null);
    assert.equal(await pins.trustFor?.("dm")(certificate), false);
  });

  it("names nobody when two rows proved the same key, even with one of them unlisted", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const identity = { identityPrivateKey: pair.privateKey, identityPublicJwk: await crypto.subtle.exportKey("jwk", pair.publicKey), scope: SCOPE };
    const dm = deriveDmKeyPair(seedOf(7), SCOPE);
    const phantom = {
      serverUserId: "phantom",
      dmKeyBinding: await signDmKeyBinding({ ...identity, dmPublicKey: dm.publicKey, serverUserId: "phantom", dmPrivateKey: dm.privateKey }),
      personKeyBinding: await signPersonKeyBinding({ ...identity, personPublicKey: BOB.publicKey, serverUserId: "phantom", personPrivateKey: BOB.privateKey }),
    };
    const pins = await setup([{ serverUserId: "bob", ...(await bobsBindings(true)) }, phantom], ["phantom"], true);
    assert.equal(await pins.personOf("dm", BOB.publicKey), null);
    assert.equal(await pins.trustFor?.("dm")(certificate), false);
  });

  it("trusts your own key even when your own row has a stray pin, as personOf does", async () => {
    let pins: Record<string, PeerPin> = {};
    const store: PeerPinStore = { read: () => pins, write: (next) => (pins = next) };
    await evaluateMemberKeys({ store, scope: SCOPE, ownKey: null, members: [{ serverUserId: "bob", ...(await bobsBindings(true)) }], myServerUserId: null });
    const asBob = mlsPinsFromPeerPins({
      store,
      scope: SCOPE,
      serverUserId: "bob",
      ownPersonKey: BOB.publicKey,
      membersOf: () => ["bob", "alice"],
      seen: { has: () => false, add: () => {} },
    });
    assert.equal(await asBob.personOf("dm", BOB.publicKey), "bob");
    assert.equal(await asBob.trustFor?.("dm")(certificate), true);
  });

  it("with requireProof, treats a member on a legacy binding as not on MLS", async () => {
    const legacy = [{ serverUserId: "bob", ...(await bobsBindings(false)) }];
    assert.equal(await (await setup(legacy, ["bob"])).personOf("dm", BOB.publicKey), "bob");
    const strict = await setup(legacy, ["bob"], true);
    assert.equal(await strict.personOf("dm", BOB.publicKey), null);
    assert.equal(await strict.trustFor?.("dm")(certificate), false);
  });
});
