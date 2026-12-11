import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { noteAccountSignIn, noteGuestClaim, OwnMemberIdChanged, ownMemberIdFor, type OwnMemberIdStore } from "./ownMemberId.ts";

function memoryStore(): OwnMemberIdStore & { ids: Record<string, string> } {
  const store = { ids: {} as Record<string, string>, read: async () => store.ids, write: async (next: Record<string, string>) => void (store.ids = next) };
  return store;
}

describe("your own member id for signing (GRYT-2689)", () => {
  it("keeps the first id a scope's token names for one key", async () => {
    const store = memoryStore();
    assert.deepEqual(await ownMemberIdFor(store, "srv:a", "k1", "bob"), { id: "bob" });
    assert.deepEqual(await ownMemberIdFor(store, "srv:a", "k1", "bob"), { id: "bob" });
  });

  it("refuses a later token naming somebody else for the same key", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "bob");
    await assert.rejects(ownMemberIdFor(store, "srv:a", "k1", "phantom"), OwnMemberIdChanged);
    assert.deepEqual(await ownMemberIdFor(store, "srv:a", "k1", "bob"), { id: "bob" }, "the refused id replaced the kept one");
  });

  it("gives a new seed its own entry, and keeps scopes apart", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "guest");
    assert.deepEqual(await ownMemberIdFor(store, "srv:a", "k2", "account"), { id: "account" });
    assert.deepEqual(await ownMemberIdFor(store, "srv:b", "k1", "elsewhere"), { id: "elsewhere" });
  });

  it("lets a claim this device sent move the id once, signed as a move from the old one", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "guest");
    await noteGuestClaim(store, "srv:a");
    assert.deepEqual(await ownMemberIdFor(store, "srv:a", "k1", "account"), { id: "account", prev: "guest" });
    assert.deepEqual(await ownMemberIdFor(store, "srv:a", "k1", "account"), { id: "account", prev: "guest" }, "later signs dropped prev");
    await assert.rejects(ownMemberIdFor(store, "srv:a", "k1", "phantom"), OwnMemberIdChanged, "the claim moved it twice");
  });

  it("counts only the first claim sent per scope, since apps resend it on every join", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "guest");
    await noteGuestClaim(store, "srv:a");
    await ownMemberIdFor(store, "srv:a", "k1", "account");
    await noteGuestClaim(store, "srv:a");
    await assert.rejects(ownMemberIdFor(store, "srv:a", "k1", "phantom"), OwnMemberIdChanged, "a resent claim moved it again");
    await noteGuestClaim(store, "srv:b");
    await ownMemberIdFor(store, "srv:b", "k1", "elsewhere");
  });

  it("lets a sign-in move each scope's id once, without prev, for a decline or a skip", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "guest_a");
    await ownMemberIdFor(store, "srv:b", "k1", "guest_b");
    await noteAccountSignIn(store, 1);
    assert.deepEqual(await ownMemberIdFor(store, "srv:a", "k1", "account_a"), { id: "account_a" });
    await assert.rejects(ownMemberIdFor(store, "srv:a", "k1", "phantom"), OwnMemberIdChanged);
    assert.deepEqual(await ownMemberIdFor(store, "srv:b", "k1", "account_b"), { id: "account_b" });
  });

  it("spends the flag on the next connect even when the id didn't change", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "bob");
    await noteGuestClaim(store, "srv:a");
    await noteAccountSignIn(store, 1);
    await ownMemberIdFor(store, "srv:a", "k1", "bob");
    await assert.rejects(ownMemberIdFor(store, "srv:a", "k1", "phantom"), OwnMemberIdChanged);
  });

  it("never takes the server's word for a merge: only these local calls open it", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "guest");
    await assert.rejects(ownMemberIdFor(store, "srv:a", "k1", "account"), OwnMemberIdChanged);
  });
});
