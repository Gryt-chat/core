import { asIdentityScope, base64Url, getPeerPin, provenForAnother, trustPinnedPersonKeys, type PeerPinStore } from "@gryt/crypto";

import type { MlsPins } from "./interfaces.js";

/**
 * `MlsPins` over the peer pins @gryt/crypto keeps, person keys included. The app still pins
 * with `evaluateMemberKeys`, passing each member's `personKeyBinding`, before the driver asks.
 */
export function mlsPinsFromPeerPins({
  store,
  scope,
  serverUserId,
  ownPersonKey,
  membersOf,
  seen,
  requireProof = false,
}: {
  store: PeerPinStore;
  scope: string;
  /** Yours on this server. Your own person key answers as you. */
  serverUserId: string;
  /** The public half of `derivePersonKeyPair(seed, scope)`. */
  ownPersonKey: Uint8Array;
  /** Everybody in the conversation. Anybody else's person key is refused there. */
  membersOf(conversationId: string): readonly string[] | Promise<readonly string[]>;
  /** Decision 4's record, kept by the app: a peer pin has no field for it yet. */
  seen: { has(serverUserId: string): boolean | Promise<boolean>; add(serverUserId: string): void | Promise<void> };
  /** Only person keys a member proved as theirs (GRYT-2689). Off until legacy bindings are gone. */
  requireProof?: boolean;
}): MlsPins {
  const identityScope = asIdentityScope(scope);
  const own = base64Url(ownPersonKey);
  const holds = (id: string, presented: string) => {
    const pin = getPeerPin(store, identityScope, id);
    // A key another member proved too, listed here or not, is a conflict and names nobody.
    return pin?.personPublicKey === presented && (!requireProof || pin.personProvenAt !== undefined) &&
      !provenForAnother(store, identityScope, id, "person", presented);
  };
  return {
    async personOf(conversationId, personPublicKey) {
      const presented = base64Url(personPublicKey);
      const members = await membersOf(conversationId);
      const peers = [...new Set(members)].filter((id) => id !== serverUserId && holds(id, presented));
      const matches = presented === own ? [serverUserId, ...peers] : peers;
      // A key pinned to two people names neither of them.
      return matches.length === 1 ? matches[0] : null;
    },
    trustFor(conversationId) {
      return async (certificate) => {
        // Your own row is `ownPersonKey`; a stray pin on it must not count you twice.
        const memberIds = (await membersOf(conversationId)).filter((id) => id !== serverUserId);
        return trustPinnedPersonKeys({ store, scope: identityScope, memberIds, ownPersonKey, requireProof })(certificate);
      };
    },
    seenOnMls: (id) => seen.has(id),
    markSeenOnMls: (id) => seen.add(id),
  };
}
