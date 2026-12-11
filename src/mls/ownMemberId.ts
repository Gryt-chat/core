/** Your own member id per scope and identity key, kept by the app. Async so either app's storage fits. */
export interface OwnMemberIdStore {
  read(): Record<string, string> | Promise<Record<string, string>>;
  write(ids: Record<string, string>): void | Promise<void>;
}

/** Shared so the two clients don't pick different storage keys. */
export const OWN_MEMBER_IDS_KEY = "ownMemberIds";

const SIGNED_IN = "signedInAt";

export class OwnMemberIdChanged extends Error {
  constructor() {
    super(
      "This server now says you're a different member than before, so this device won't sign new keys for you there. " +
        "Your messages still open. If you moved a guest to your account on another device, sign out and back in here.",
    );
    this.name = "OwnMemberIdChanged";
  }
}

/** The id to sign `sub` with, and `prev` when this device carried an earlier row of yours over to it. */
export interface OwnMemberId {
  id: string;
  prev?: string;
}

/** Call when somebody signs in to an account here: each scope's next id may then change, once. */
export async function noteAccountSignIn(store: OwnMemberIdStore, now = Date.now()): Promise<void> {
  await store.write({ ...(await store.read()), [SIGNED_IN]: String(now) });
}

/**
 * Call when this device sends a guest claim on `scope`: the next id there may change, once, and is signed as a move.
 * Apps resend the claim on every join, so only the first send per scope counts until sign-out clears the store.
 */
export async function noteGuestClaim(store: OwnMemberIdStore, scope: string): Promise<void> {
  const ids = await store.read();
  if (ids[`carried ${scope}`] !== undefined) return;
  await store.write({ ...ids, [`carry ${scope}`]: "1", [`carried ${scope}`]: "1" });
}

/**
 * The id to sign a binding's `sub` with (GRYT-2689). The token's id is read unverified, so the first one per scope
 * and identity key is kept and a later different one throws, unless this device just signed in or sent a claim.
 */
export async function ownMemberIdFor(store: OwnMemberIdStore, scope: string, thumbprint: string, fromToken: string): Promise<OwnMemberId> {
  const ids = { ...(await store.read()) };
  const key = `${scope} ${thumbprint}`;
  const prevKey = `prev ${key}`;
  const signedIn = ids[SIGNED_IN];
  const carry = ids[`carry ${scope}`] !== undefined;
  const mayChange = carry || (signedIn !== undefined && ids[`used ${scope}`] !== signedIn);
  // Each flag is spent on this scope's next connect, whatever it brings.
  if (signedIn !== undefined) ids[`used ${scope}`] = signedIn;
  delete ids[`carry ${scope}`];

  const pinned = ids[key];
  if (pinned !== undefined && pinned !== fromToken) {
    if (!mayChange) throw new OwnMemberIdChanged();
    if (carry) ids[prevKey] = pinned;
    else delete ids[prevKey];
  }
  ids[key] = fromToken;
  await store.write(ids);
  const prev = ids[prevKey];
  return prev === undefined ? { id: fromToken } : { id: fromToken, prev };
}
