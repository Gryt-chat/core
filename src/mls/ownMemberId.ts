/** Your own member id per scope and identity key, kept by the app. Async so either app's storage fits. */
export interface OwnMemberIdStore {
  read(): Record<string, string> | Promise<Record<string, string>>;
  write(ids: Record<string, string>): void | Promise<void>;
}

/** Shared so the two clients don't pick different storage keys. */
export const OWN_MEMBER_IDS_KEY = "ownMemberIds";

export class OwnMemberIdChanged extends Error {
  constructor() {
    super("This server now says you're a different member than before, so this device won't sign your keys for it.");
    this.name = "OwnMemberIdChanged";
  }
}

/**
 * The id to sign a binding's `sub` with (GRYT-2689). The token's id is read unverified, so the first one per
 * scope and identity key (`thumbprint`) is kept and a later different one throws. A new seed starts afresh.
 */
export async function ownMemberIdFor(store: OwnMemberIdStore, scope: string, thumbprint: string, fromToken: string): Promise<string> {
  const ids = await store.read();
  const key = `${scope} ${thumbprint}`;
  const pinned = ids[key];
  if (pinned === undefined) await store.write({ ...ids, [key]: fromToken });
  else if (pinned !== fromToken) throw new OwnMemberIdChanged();
  return fromToken;
}

/** Forgets the kept ids for `scope`, after a guest merges into an account there and the id moves with it. */
export async function forgetOwnMemberId(store: OwnMemberIdStore, scope: string): Promise<void> {
  const ids = await store.read();
  await store.write(Object.fromEntries(Object.entries(ids).filter(([key]) => !key.startsWith(`${scope} `))));
}
