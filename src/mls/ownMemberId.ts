/** Your own member id per scope, kept by the app. Async so either app's storage fits. */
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
 * The id to sign a binding's `sub` with (GRYT-2689). The token's id is read unverified, so the first
 * one per scope is kept and a later different one throws: else a server could have you prove keys for a phantom.
 */
export async function ownMemberIdFor(store: OwnMemberIdStore, scope: string, fromToken: string): Promise<string> {
  const ids = await store.read();
  const pinned = ids[scope];
  if (pinned === undefined) await store.write({ ...ids, [scope]: fromToken });
  else if (pinned !== fromToken) throw new OwnMemberIdChanged();
  return fromToken;
}
