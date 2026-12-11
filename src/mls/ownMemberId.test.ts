import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OwnMemberIdChanged, ownMemberIdFor, type OwnMemberIdStore } from "./ownMemberId.ts";

function memoryStore(): OwnMemberIdStore & { ids: Record<string, string> } {
  const store = { ids: {} as Record<string, string>, read: async () => store.ids, write: async (next: Record<string, string>) => void (store.ids = next) };
  return store;
}

describe("your own member id for signing (GRYT-2689)", () => {
  it("keeps the first id a scope's token names", async () => {
    const store = memoryStore();
    assert.equal(await ownMemberIdFor(store, "srv:a", "bob"), "bob");
    assert.equal(await ownMemberIdFor(store, "srv:a", "bob"), "bob");
    assert.deepEqual(store.ids, { "srv:a": "bob" });
  });

  it("refuses a later token naming somebody else on the same scope", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "bob");
    await assert.rejects(ownMemberIdFor(store, "srv:a", "phantom"), OwnMemberIdChanged);
    assert.deepEqual(store.ids, { "srv:a": "bob" }, "the refused id replaced the kept one");
  });

  it("keeps scopes apart", async () => {
    const store = memoryStore();
    await ownMemberIdFor(store, "srv:a", "bob");
    assert.equal(await ownMemberIdFor(store, "srv:b", "bob-elsewhere"), "bob-elsewhere");
  });
});
