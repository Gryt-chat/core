import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { forgetOwnMemberId, OwnMemberIdChanged, ownMemberIdFor, type OwnMemberIdStore } from "./ownMemberId.ts";

function memoryStore(): OwnMemberIdStore & { ids: Record<string, string> } {
  const store = { ids: {} as Record<string, string>, read: async () => store.ids, write: async (next: Record<string, string>) => void (store.ids = next) };
  return store;
}

describe("your own member id for signing (GRYT-2689)", () => {
  it("keeps the first id a scope's token names for one key", async () => {
    const store = memoryStore();
    assert.equal(await ownMemberIdFor(store, "srv:a", "k1", "bob"), "bob");
    assert.equal(await ownMemberIdFor(store, "srv:a", "k1", "bob"), "bob");
    assert.deepEqual(store.ids, { "srv:a k1": "bob" });
  });

  it("refuses a later token naming somebody else for the same key", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "bob");
    await assert.rejects(ownMemberIdFor(store, "srv:a", "k1", "phantom"), OwnMemberIdChanged);
    assert.deepEqual(store.ids, { "srv:a k1": "bob" }, "the refused id replaced the kept one");
  });

  it("gives a new seed its own entry", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "guest");
    assert.equal(await ownMemberIdFor(store, "srv:a", "k2", "account"), "account");
  });

  it("starts afresh on a scope once its ids are forgotten, and leaves other scopes", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "guest");
    await ownMemberIdFor(store, "srv:ab", "k1", "other");
    await forgetOwnMemberId(store, "srv:a");
    assert.equal(await ownMemberIdFor(store, "srv:a", "k1", "account"), "account");
    assert.deepEqual(store.ids, { "srv:ab k1": "other", "srv:a k1": "account" });
  });

  it("keeps scopes apart", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "k1", "bob");
    assert.equal(await ownMemberIdFor(store, "srv:b", "k1", "bob-elsewhere"), "bob-elsewhere");
  });
});
