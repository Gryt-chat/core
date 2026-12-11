import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { asIdentityScope, base64Url, type PeerPin } from "@gryt/crypto";

import { mlsPinsFromPeerPins } from "./pins.ts";

const SCOPE = "srv:pins";
const key = (n: number) => new Uint8Array(32).fill(n);
const ME = key(1);
const BOB = key(2);

function pinsWith(people: Record<string, Uint8Array>, members: string[]) {
  const store: Record<string, PeerPin> = {};
  for (const [id, personKey] of Object.entries(people)) {
    store[`${asIdentityScope(SCOPE)} ${id}`] = { thumbprint: `id-${id}`, dmPublicKey: "", personPublicKey: base64Url(personKey), firstSeenAt: 0, lastSeenAt: 0 };
  }
  return mlsPinsFromPeerPins({
    store: { read: () => store, write: () => {} },
    scope: SCOPE,
    serverUserId: "me",
    ownPersonKey: ME,
    membersOf: () => members,
    seen: new Set(),
  });
}

describe("mlsPinsFromPeerPins.personOf", () => {
  it("names the one member pinned with a key, and you for your own", async () => {
    const pins = pinsWith({ bob: BOB }, ["me", "bob"]);
    assert.equal(await pins.personOf("dm", BOB), "bob");
    assert.equal(await pins.personOf("dm", ME), "me");
    assert.equal(await pins.personOf("dm", key(9)), null);
  });

  it("names nobody when a phantom member is pinned with Bob's key (GRYT-2689)", async () => {
    const pins = pinsWith({ bob: BOB, phantom: BOB }, ["me", "bob", "phantom"]);
    assert.equal(await pins.personOf("dm", BOB), null);
  });

  it("names nobody when another member is pinned with your own key", async () => {
    const pins = pinsWith({ phantom: ME }, ["me", "phantom"]);
    assert.equal(await pins.personOf("dm", ME), null);
  });

  it("ignores a pin for somebody outside the conversation", async () => {
    const pins = pinsWith({ bob: BOB, outsider: BOB }, ["me", "bob"]);
    assert.equal(await pins.personOf("dm", BOB), "bob");
  });
});
