import {
  addMlsMembers,
  asIdentityScope,
  base64UrlDecode,
  createMlsGroup,
  decodeMlsGroupState,
  encodeMlsGroupState,
  encryptMlsMessage,
  forgetMlsSecrets,
  generateMlsKeyPackage,
  joinMlsGroup,
  joinMlsGroupExternally,
  mlsGroupInfo,
  mlsGroupInfoForJoining,
  mlsGroupInfoDeviceIds,
  mlsGroupMembers,
  mlsMessageSender,
  mlsWelcomeRefs,
  processMlsMessage,
  readDeviceCertificate,
  readMlsKeyPackage,
  removeMlsMembers,
  sealDmPreview,
  verifyDmPreviewKey,
  type DmPreview,
  type DeviceCertificate,
  type MlsCommit,
  type MlsGroupState,
  type MlsTrust,
} from "@gryt/crypto";

import type {
  DmSealingMode,
  MlsClaimedKeyPackage,
  MlsDeviceRecord,
  MlsListedDevice,
  MlsDeviceRef,
  MlsDmDriver,
  MlsDmDriverOptions,
  MlsGroupRecord,
  MlsKeyPackageRecord,
  MlsLogEntry,
  MlsOwnDevice,
  MlsRefusal,
  MlsReply,
  MlsTransport,
  MlsWelcomeDelivery,
} from "./interfaces.js";
import type { MlsAddOwnDeviceOptions, MlsDmDiagnostics, MlsGroupPosition, MlsOwnDeviceAdd } from "./interfaces.js";

/** Devices per person per server. Must match the server's MLS_MAX_DEVICES, or extra devices are left out quietly. */
const MLS_MAX_DEVICES_PER_PERSON = 100;
const COMMIT_ATTEMPTS = 5;
const OWN_DEVICE_ADDS_AT_ONCE = 20;
/** A link-path call that comes back `rate_limited` waits `retryAfterMs` and goes again, this many times, if the wait is under the cap. */
const RATE_LIMIT_RETRIES = 4;
const RATE_LIMIT_MAX_WAIT_MS = 15_000;
/** socket.io closes the connection on a packet with more than 10 binary parts (GRYT-1522). */
const MAX_BINARY_PARTS = 10;
const LOG_PAGE = MAX_BINARY_PARTS;
const PUBLISH_BATCH = MAX_BINARY_PARTS - 1;
/** The server's cap on files in one message. */
const MAX_ATTACHMENT_IDS = 10;
const WELCOME_WAIT_MS = 10_000;
/** How often a device out of a group asks to be added, unless the person asks. */
const ASK_AGAIN_MS = 60_000;
/** A message can beat the Welcome that comes with it, so a missing group is only news after this. */
const NOT_ADDED_GRACE_MS = 3_000;
/** The same cap as a message that isn't MLS: after this a send fails and the text goes back. */
const SEND_GIVE_UP_MS = 5 * 60_000;
/** A send with no answer goes again after this, or sooner if the connection comes back. */
const RESEND_AFTER_MS = 2_000;
/** The server keeps Welcomes 30 days; a last-resort package is replaced with a week to go. */
const WELCOME_KEEP_S = 30 * 86_400;
const RENEW_BEFORE_S = 7 * 86_400;

export type MlsDriverErrorCode =
  | "refused"
  | "not_own_device"
  | "no_device"
  | "waiting_for_welcome"
  | "not_in_group"
  | "unexpected_member"
  | "peer_unverified"
  | "too_many_attachments"
  | "commit_retries"
  | "device_removed"
  | "offline"
  | "stopped";

export class MlsDriverError extends Error {
  code: MlsDriverErrorCode;
  /** The server's refusal, when there was one. */
  refusal?: MlsRefusal;

  constructor(code: MlsDriverErrorCode, message: string, refusal?: MlsRefusal) {
    super(message);
    this.name = "MlsDriverError";
    this.code = code;
    this.refusal = refusal;
  }
}

function refused(what: string, r: MlsRefusal): MlsDriverError {
  return new MlsDriverError("refused", `${what}: ${r.error} (${r.message})`, r);
}

/** A refusal that says nothing about the request, only that the server couldn't be reached. */
function unreachable(r: MlsRefusal | unknown): "offline" | "timeout" | null {
  const error = r instanceof MlsDriverError ? r.refusal?.error : (r as MlsRefusal | undefined)?.error;
  return error === "offline" || error === "timeout" ? error : null;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const epochOf = (state: MlsGroupState) => Number(mlsGroupInfo(state).epoch);
const MAX_PREVIEW_PHONES = 20;
const groupIdOf = (state: MlsGroupState) => toHex(base64UrlDecode(mlsGroupInfo(state).groupId));

/* One job at a time per key, in the order they were asked for. A job must never wait on
   another job with its own key. */
function keyedQueue() {
  const tails = new Map<string, Promise<void>>();
  return <T>(key: string, job: () => Promise<T>): Promise<T> => {
    const result = (tails.get(key) ?? Promise.resolve()).then(job);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

/** A group in memory while one job works on it. `rec.state` is only rewritten on save. */
interface Open {
  rec: MlsGroupRecord;
  state: MlsGroupState;
}

export function createMlsDmDriver(options: MlsDmDriverOptions): MlsDmDriver {
  const { store, pins, events, serverUserId: self, capability } = options;

  /* Once the server says `device_removed`, nothing goes to it again from this driver:
     no sync, and above all no publish that could register this device back. */
  let removed = false;
  const removedError = (r?: MlsRefusal) =>
    new MlsDriverError("device_removed", "This device was removed from encrypted messages on this server.", r);
  // Sends fail at once on rate_limited, so a later message can't overtake one that's waiting.
  function guarded<Req, Res extends object>(call: (req: Req) => Promise<MlsReply<Res>>, retry = false) {
    const once = async (req: Req): Promise<MlsReply<Res>> => {
      if (removed) throw removedError();
      const r = await call(req);
      if (!r.ok && r.error === "device_removed") {
        if (!removed) {
          removed = true;
          events.onDeviceRemoved?.();
        }
        throw removedError(r);
      }
      return r;
    };
    const waitOf = (r: MlsReply<Res>) => (!r.ok && r.error === "rate_limited" ? Number(r.retryAfterMs ?? 1000) : NaN);
    // Once refused, calls go one at a time until the queue empties: retried in parallel, they take each other's turn.
    const lane = keyedQueue();
    let queued = 0;
    const inTurn = (req: Req, refusal?: MlsReply<Res>) => {
      queued++;
      return lane("", async () => {
        try {
          let r = refusal ?? (await once(req));
          for (let tries = 0; tries < RATE_LIMIT_RETRIES; tries++) {
            const wait = waitOf(r);
            if (!(wait >= 0 && wait <= RATE_LIMIT_MAX_WAIT_MS)) break;
            await new Promise((resolve) => setTimeout(resolve, wait));
            r = await once(req);
          }
          return r;
        } finally {
          queued--;
        }
      });
    };
    return async (req: Req): Promise<MlsReply<Res>> => {
      if (!retry) return once(req);
      if (queued > 0) return inTurn(req);
      const r = await once(req);
      return Number.isNaN(waitOf(r)) ? r : inTurn(req, r);
    };
  }
  const raw = options.transport;
  const rawRequestAdd = raw.requestAdd?.bind(raw);
  const rawPutGroupInfo = raw.putGroupInfo?.bind(raw);
  const rawGetGroupInfo = raw.getGroupInfo?.bind(raw);
  const rawReplaceGroup = raw.replaceGroup?.bind(raw);
  const transport: MlsTransport = {
    publishKeyPackages: guarded((req) => raw.publishKeyPackages(req), true),
    claimKeyPackages: guarded((req) => raw.claimKeyPackages(req), true),
    listDevices: guarded((req) => raw.listDevices(req)),
    removeDevice: guarded((req) => raw.removeDevice(req)),
    createGroup: guarded((req) => raw.createGroup(req)),
    commit: guarded((req) => raw.commit(req), true),
    send: guarded((req) => raw.send(req)),
    fetchLog: guarded((req) => raw.fetchLog(req), true),
    sync: guarded((req) => raw.sync(req), true),
    ackWelcomes: guarded((req) => raw.ackWelcomes(req), true),
    ...(rawRequestAdd ? { requestAdd: guarded(rawRequestAdd) } : {}),
    ...(rawPutGroupInfo ? { putGroupInfo: guarded(rawPutGroupInfo, true) } : {}),
    ...(rawGetGroupInfo ? { getGroupInfo: guarded(rawGetGroupInfo) } : {}),
    ...(rawReplaceGroup ? { replaceGroup: guarded(rawReplaceGroup) } : {}),
  };
  const scope = asIdentityScope(options.scope);
  const trusts = new Map<string, MlsTrust>();
  /** What the engine asks about every leaf: is it somebody in this conversation, by pin. */
  function trustFor(conversationId: string): MlsTrust {
    let t = trusts.get(conversationId);
    if (!t) {
      const trustPersonKey = pins.trustFor?.(conversationId) ?? (async (c) => (await pins.personOf(conversationId, c.personPublicKey)) !== null);
      t = { scope, trustPersonKey };
      trusts.set(conversationId, t);
    }
    return t;
  }
  const run = keyedQueue();

  let device: MlsDeviceRecord | null = null;
  let registered = false;
  /** Conversations whose device list was checked since the last `mls:devices:changed`. */
  const reconciled = new Set<string>();
  const seen = new Set<string>();
  const welcomeWaiters = new Map<string, (() => void)[]>();
  /** Conversations with a Welcome for this device that it couldn't join yet, most likely an unpinned member. */
  const unjoinable = new Set<string>();
  const asked = new Map<string, number>();
  /** Groups this device was taken out of here. It doesn't ask its way back into those. */
  const left = new Set<string>();

  /** A send's ciphertext once it has been on the wire, and its seq once the log shows it. */
  interface Flight {
    conversationId: string;
    message: Uint8Array | null;
    seq: number | null;
    previews?: { deviceId: string; blob: string }[];
  }
  const flights = new Set<Flight>();
  let waitingForServer = false;
  let stopped = false;
  const paused = new Set<{ resume(): void; fail(e: Error): void }>();
  const giveUpMs = options.sendGiveUpMs ?? SEND_GIVE_UP_MS;

  function setWaiting(next: boolean): void {
    if (waitingForServer === next) return;
    waitingForServer = next;
    events.onWaiting?.(next);
  }

  /** Until `start()` has caught up again, or `ms`. Fails at the deadline or on `stop()`. */
  function pause(deadline: number, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const left = deadline - Date.now();
      if (stopped || left <= 0) return reject(stopped ? stoppedError() : gaveUpError());
      const done = (then: () => void) => {
        clearTimeout(timer);
        paused.delete(entry);
        then();
      };
      const entry = { resume: () => done(resolve), fail: (e: Error) => done(() => reject(e)) };
      const timer = setTimeout(() => (Date.now() >= deadline ? entry.fail(gaveUpError()) : entry.resume()), Math.min(left, ms));
      paused.add(entry);
    });
  }
  const gaveUpError = () => new MlsDriverError("offline", "The server didn't answer in time, so the message wasn't sent.");
  const stoppedError = () => new MlsDriverError("stopped", "This connection has closed.");

  let loadingDevice: Promise<MlsDeviceRecord> | null = null;
  async function ownDevice(): Promise<MlsDeviceRecord> {
    if (device) return device;
    loadingDevice ??= (async () => {
      let d = await store.loadDevice();
      if (!d) {
        d = await options.newDevice();
        await store.saveDevice(d);
      } else {
        d = await replaceIfOtherPerson(d);
      }
      return (device = d);
    })().finally(() => (loadingDevice = null));
    return loadingDevice;
  }

  /** Drops this device's copy of a group, remembering the epoch it reached so a replayed Welcome or GroupInfo can't bring it back. */
  async function dropGroup(conversationId: string, state: MlsGroupState): Promise<void> {
    const rec = await store.loadGroup(conversationId);
    if (rec) {
      const loaded = await ownDevice();
      // Read and written with no await between, so two groups dropped at once both stay.
      const d = device ?? loaded;
      device = { ...d, epochFloors: { ...d.epochFloors, [rec.groupId]: Math.max(epochOf(state), d.epochFloors?.[rec.groupId] ?? -1) } };
      await store.saveDevice(device);
    }
    await store.deleteGroup(conversationId);
  }

  /** At or below the epoch a dropped copy of this group reached: a replay, never a way back in. */
  async function belowFloor(groupId: string, epoch: number): Promise<boolean> {
    const floor = (await ownDevice()).epochFloors?.[groupId];
    return floor !== undefined && epoch <= floor;
  }

  /* Linking swaps the seed, so a device made before it is certified by a person nobody pins.
     A leaf can't be re-certified: the old device leaves the server and its groups for a new one. */
  async function replaceIfOtherPerson(d: MlsDeviceRecord): Promise<MlsDeviceRecord> {
    if (!capability) return d;
    const personOf = (r: MlsDeviceRecord) => readDeviceCertificate(r.certificate, scope).personPublicKey;
    const stored = personOf(d);
    if (options.ownPersonKey && sameBytes(stored, options.ownPersonKey)) return d;
    const fresh = await options.newDevice();
    if (sameBytes(stored, personOf(fresh))) return d;
    // Raw, so the old device's removal isn't taken for this one's.
    const r = await raw.removeDevice({ deviceId: d.deviceId });
    if (!r.ok && r.error !== "unknown_device" && r.error !== "device_removed") throw refused("Removing the old device", r);
    for (const g of await store.listGroups()) await store.deleteGroup(g.conversationId);
    for (const k of await store.listKeyPackages()) await store.deleteKeyPackage(k.ref);
    await store.saveDevice(fresh);
    return fresh;
  }

  async function markSeen(serverUserId: string): Promise<void> {
    if (serverUserId === self || seen.has(serverUserId)) return;
    await pins.markSeenOnMls(serverUserId);
    seen.add(serverUserId);
  }

  /** Every person with a leaf in the group, by pin. Null for a leaf nobody's pin covers. */
  async function peopleIn(conversationId: string, state: MlsGroupState): Promise<(string | null)[]> {
    const members = mlsGroupMembers(state, scope);
    return Promise.all(members.map((m) => pins.personOf(conversationId, m.certificate.personPublicKey)));
  }

  /* The other person by their leaves, else whoever the push names: a peer whose every leaf is
     under a key they no longer have would otherwise never be reconciled out of it. */
  async function peerIn(conversationId: string, state: MlsGroupState, pushedBy: string): Promise<string | undefined> {
    const byLeaf = (await peopleIn(conversationId, state)).find((p): p is string => !!p && p !== self);
    return byLeaf ?? (pushedBy !== self ? pushedBy : undefined);
  }

  async function notePeople(conversationId: string, state: MlsGroupState): Promise<void> {
    for (const person of await peopleIn(conversationId, state)) if (person) await markSeen(person);
  }

  async function save(open: Open, cursor = open.rec.cursor): Promise<void> {
    open.rec = { ...open.rec, state: encodeMlsGroupState(open.state), cursor };
    await store.saveGroup(open.rec);
  }

  /** Where each device went into each group, as this driver saw it happen. Memory only. */
  const joins = new Map<string, Map<string, { seq: number; epoch: number; byThisDevice: boolean }>>();

  function noteJoins(conversationId: string, before: MlsGroupState, after: MlsGroupState, seq: number, byThisDevice: boolean) {
    if (before === after) return;
    const had = new Set(mlsGroupMembers(before, scope).map((m) => m.certificate.deviceId));
    const here = joins.get(conversationId) ?? new Map();
    for (const { certificate } of mlsGroupMembers(after, scope)) {
      if (!had.has(certificate.deviceId)) here.set(certificate.deviceId, { seq, epoch: epochOf(after), byThisDevice });
    }
    if (here.size) joins.set(conversationId, here);
  }

  async function load(conversationId: string): Promise<Open | null> {
    const rec = await store.loadGroup(conversationId);
    return rec ? { rec, state: decodeMlsGroupState(rec.state, trustFor(conversationId)) } : null;
  }

  // ── KeyPackages ─────────────────────────────────────────────────────

  async function topUp(counts: { unclaimed: number; lastResort: boolean; target: number }, forceLastResort = false) {
    const d = await ownDevice();
    const now = Math.floor(Date.now() / 1000);
    const held = await store.listKeyPackages();
    // A Welcome can still name a package for as long as the server keeps Welcomes.
    for (const k of held) if (k.expiresAt !== undefined && k.expiresAt < now - WELCOME_KEEP_S) await store.deleteKeyPackage(k.ref);
    const newestLast = held.filter((k) => k.lastResort).sort((a, b) => b.createdAt - a.createdAt)[0];
    // One with no expiresAt predates lifetimes, and readers now refuse it.
    const lastRunningOut = !!newestLast && (newestLast.expiresAt === undefined || newestLast.expiresAt - now < RENEW_BEFORE_S);

    const wanted = !registered || counts.unclaimed < counts.target / 2 ? counts.target - counts.unclaimed : 0;
    const needLastResort = !counts.lastResort || forceLastResort || lastRunningOut;
    if (wanted <= 0 && !needLastResort && registered) return;

    const make = async (lastResort: boolean): Promise<MlsKeyPackageRecord> => {
      const kp = await generateMlsKeyPackage(d);
      return { ...kp, lastResort, createdAt: Date.now() };
    };
    const fresh: MlsKeyPackageRecord[] = [];
    for (let i = 0; i < wanted; i++) fresh.push(await make(false));
    const last = needLastResort ? await make(true) : undefined;
    // The private halves are stored first, so a Welcome can never name one this device lost.
    await store.putKeyPackages(last ? [...fresh, last] : fresh);

    // Nine at a time, and the last-resort one rides with the last batch.
    const all = fresh.map((k) => k.keyPackage);
    for (let i = 0; i === 0 || i < all.length; i += PUBLISH_BATCH) {
      const keyPackages = all.slice(i, i + PUBLISH_BATCH);
      const final = i + PUBLISH_BATCH >= all.length;
      const r = await transport.publishKeyPackages({
        deviceId: d.deviceId,
        keyPackages,
        lastResort: final ? last?.keyPackage : undefined,
      });
      if (!r.ok) throw refused("Publishing KeyPackages", r);
      registered = true;
    }
  }

  async function syncAndTopUp(forceLastResort = false): Promise<MlsWelcomeDelivery[]> {
    const d = await ownDevice();
    const r = await transport.sync({ deviceId: d.deviceId });
    if (!r.ok) throw refused("Sync", r);
    registered = r.registered;
    await topUp(r.keyPackages, forceLastResort);
    return r.welcomes;
  }

  // ── The log ─────────────────────────────────────────────────────────

  /** Returns false once the group can't go on from here; the state is kept, not dropped. */
  async function applyEntry(open: Open, e: MlsLogEntry): Promise<boolean> {
    if (e.seq <= open.rec.cursor) return true;
    const d = await ownDevice();
    const current = epochOf(open.state);

    if (e.kind === "commit") {
      const before = open.state;
      const pending = open.rec.pending;
      if (pending && sameBytes(pending.commit, e.data)) {
        open.state = decodeMlsGroupState(pending.state, trustFor(open.rec.conversationId));
      } else if (e.epoch < current) {
        // Already in this state: our own commit, or one from before this device joined.
      } else if (e.epoch > current) {
        events.onGroupLost?.({ conversationId: open.rec.conversationId, reason: "out_of_sync" });
        return false;
      } else {
        try {
          const r = await processMlsMessage(open.state, e.data, scope);
          if (r.kind === "handshake" && r.removed) {
            await dropGroup(open.rec.conversationId, open.state);
            left.add(open.rec.conversationId);
            events.onGroupLost?.({ conversationId: open.rec.conversationId, reason: "removed" });
            return false;
          }
          open.state = r.state;
        } catch {
          events.onGroupLost?.({ conversationId: open.rec.conversationId, reason: "out_of_sync" });
          return false;
        }
      }
      open.rec = { ...open.rec, pending: undefined };
      noteJoins(open.rec.conversationId, before, open.state, e.seq, !!pending && sameBytes(pending.commit, e.data));
      await notePeople(open.rec.conversationId, open.state);
    } else if (e.kind === "proposal") {
      if (e.epoch === current) {
        try {
          open.state = (await processMlsMessage(open.state, e.data)).state;
        } catch {
          events.onUndecryptable?.({ conversationId: open.rec.conversationId, seq: e.seq, reason: "bad_proposal" });
        }
      }
    } else {
      const sender = await mlsMessageSender(open.state, e.data, scope).catch(() => null);
      // By leaf key, which nobody else can sign a leaf with: a device id is whatever its owner chose.
      if (sender && sameBytes(sender.leafSignatureKey, d.publicKey)) {
        // A send whose answer never came: the log says it landed, so it isn't sent again.
        for (const f of flights) {
          if (f.conversationId === open.rec.conversationId && f.seq === null && f.message && sameBytes(f.message, e.data)) f.seq = e.seq;
        }
      } else if (e.epoch >= open.rec.joinedEpoch) {
        let message: { plaintext: Uint8Array; person: string; deviceId: string } | null = null;
        try {
          const r = await processMlsMessage(open.state, e.data);
          if (r.kind !== "application") throw new Error("Not an application message.");
          // Kept even when refused below: processing zeroed the key it used in the old state.
          open.state = r.state;
          // Who sent it is the leaf whose signature was just checked, never the server's label for it.
          const person = sender && (await pins.personOf(open.rec.conversationId, sender.personPublicKey));
          if (!sender || !person || person !== e.senderServerUserId || sender.deviceId !== e.senderDeviceId) {
            throw new Error("The log names a different sender from the message.");
          }
          message = { plaintext: r.plaintext, person, deviceId: sender.deviceId };
        } catch {
          events.onUndecryptable?.({ conversationId: open.rec.conversationId, seq: e.seq, reason: "undecryptable" });
        }
        if (message) {
          await events.onMessage({
            conversationId: open.rec.conversationId,
            seq: e.seq,
            epoch: e.epoch,
            senderServerUserId: message.person,
            senderDeviceId: message.deviceId,
            plaintext: message.plaintext,
            createdAt: e.createdAt,
          });
          await markSeen(message.person);
        }
      }
    }
    await save(open, e.seq);
    return true;
  }

  /** Everything after the cursor, a page at a time. False when the group stopped. */
  async function catchUp(open: Open): Promise<boolean> {
    for (;;) {
      const r = await transport.fetchLog({ conversationId: open.rec.conversationId, after: open.rec.cursor, limit: LOG_PAGE });
      if (!r.ok) throw refused("Reading the group log", r);
      if (r.group && r.group.groupId !== open.rec.groupId) {
        events.onGroupLost?.({ conversationId: open.rec.conversationId, reason: "out_of_sync" });
        return false;
      }
      if (r.gap && open.rec.cursor > 0) {
        events.onUndecryptable?.({ conversationId: open.rec.conversationId, seq: open.rec.cursor + 1, reason: "gap" });
      }
      for (const e of r.entries) if (!(await applyEntry(open, e))) return false;
      if (r.nextCursor > open.rec.cursor) await save(open, r.nextCursor);
      if (!r.hasMore) return true;
    }
  }

  // ── Commits ─────────────────────────────────────────────────────────

  /** Builds on the latest state, and on stale_epoch catches up and builds again. */
  async function commitWithRetry(open: Open, build: (state: MlsGroupState) => Promise<MlsCommit | null>): Promise<void> {
    const d = await ownDevice();
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      const c = await build(open.state);
      if (!c) return;
      open.rec = { ...open.rec, pending: { commit: c.commit, state: encodeMlsGroupState(c.state) } };
      await save(open);

      const r = await transport.commit({
        conversationId: open.rec.conversationId,
        deviceId: d.deviceId,
        commit: c.commit,
        welcome: c.welcome,
      });
      if (r.ok) {
        noteJoins(open.rec.conversationId, open.state, c.state, r.seq, true);
        open.state = c.state;
        forgetMlsSecrets(c.consumed);
        open.rec = { ...open.rec, pending: undefined };
        await save(open);
        void publishGroupInfo(open);
        return;
      }
      open.rec = { ...open.rec, pending: undefined };
      await save(open);
      if (r.error === "stale_epoch") {
        if (!(await catchUp(open))) throw new MlsDriverError("not_in_group", "This device lost its place in the group.");
        continue;
      }
      if (r.error === "no_group") {
        // Saved locally but never registered, from a crash in between.
        const created = await transport.createGroup({ conversationId: open.rec.conversationId, groupId: open.rec.groupId });
        if (created.ok) continue;
        // A copy that has read the log was registered, so the server's word alone doesn't remove it.
        if (open.rec.cursor === 0) await dropGroup(open.rec.conversationId, open.state);
        throw refused("Registering the group", created);
      }
      throw refused("Committing", r);
    }
    throw new MlsDriverError("commit_retries", "Other commits kept getting there first.");
  }

  /** Removes leaves for devices the server no longer lists, and with `adds` adds new ones. */
  async function reconcile(open: Open, peer: string, adds: boolean): Promise<void> {
    const d = await ownDevice();
    const conversationId = open.rec.conversationId;
    const r = await transport.listDevices({ conversationId });
    if (!r.ok) throw refused("Listing devices", r);
    const listed = r.devices.filter((x) => x.serverUserId === self || x.serverUserId === peer);
    if (!listed.some((x) => x.serverUserId === self && x.deviceId === d.deviceId)) return;
    const treeIds = (s: MlsGroupState) => new Set(mlsGroupMembers(s, scope).map((m) => m.certificate.deviceId));

    const ownerOf = (id: string) => listed.find((x) => x.deviceId === id)?.serverUserId;
    /* An old device of `whose`: listed under them, on a key that isn't theirs. Only for people whose current
       key is known (yours always, theirs once a package of theirs checked out), or a pin still loading would evict them. */
    const removeStale = (whose: ReadonlySet<string>) =>
      commitWithRetry(open, async (s) => {
        const gone: string[] = [];
        for (const m of mlsGroupMembers(s, scope)) {
          const id = m.certificate.deviceId;
          const owner = ownerOf(id);
          if (id === d.deviceId) continue;
          if (!owner) gone.push(id);
          else if (whose.has(owner) && (await pins.personOf(conversationId, m.certificate.personPublicKey)) !== owner) gone.push(id);
        }
        return gone.length ? removeMlsMembers(s, gone, scope) : null;
      });
    await removeStale(new Set([self]));
    if (!adds) return;

    const inTree = treeIds(open.state);
    const wanted = listed.filter((x) => !inTree.has(x.deviceId) && x.deviceId !== d.deviceId);
    if (wanted.length === 0) return;
    let asking: MlsDeviceRef[] = wanted;
    let addedPeer = false;
    // A package out of date, by the reader or by addMlsMembers, gets one fresh claim for that device.
    for (let round = 0; round < 2 && asking.length > 0; round++) {
      const claim = await transport.claimKeyPackages({ conversationId, deviceId: d.deviceId, devices: asking });
      if (!claim.ok) throw refused("Claiming KeyPackages", claim);
      asking = [];
      const verified: MlsClaimedKeyPackage[] = [];
      for (const kp of claim.keyPackages) {
        const verdict = await vouchedFor(conversationId, kp, peer);
        if (verdict === "ok") verified.push(kp);
        else if (verdict === "unreadable") asking.push({ serverUserId: kp.serverUserId, deviceId: kp.deviceId });
      }
      if (verified.some((kp) => kp.serverUserId === peer)) await removeStale(new Set([self, peer]));

      await commitWithRetry(open, async (s) => {
        const tree = treeIds(s);
        const counts = new Map<string, number>();
        for (const person of await peopleIn(conversationId, s)) if (person) counts.set(person, (counts.get(person) ?? 0) + 1);
        const add: MlsClaimedKeyPackage[] = [];
        for (const kp of verified) {
          const n = counts.get(kp.serverUserId) ?? 0;
          if (tree.has(kp.deviceId) || n >= MLS_MAX_DEVICES_PER_PERSON) continue;
          counts.set(kp.serverUserId, n + 1);
          add.push(kp);
        }
        if (add.length === 0) return null;
        try {
          const c = await addMlsMembers(s, add.map((k) => k.keyPackage));
          addedPeer ||= add.some((k) => k.serverUserId === peer);
          return c;
        } catch {
          asking.push(...add.map((k) => ({ serverUserId: k.serverUserId, deviceId: k.deviceId })));
          return null;
        }
      });
    }
    if (addedPeer) await markSeen(peer);
  }

  /** The certificate names the device the server said, under the person key pinned for that member. */
  async function vouchedFor(
    conversationId: string,
    kp: MlsClaimedKeyPackage,
    peer: string,
  ): Promise<"ok" | "unreadable" | "refused"> {
    if (kp.serverUserId !== self && kp.serverUserId !== peer) return "refused";
    let certificate: DeviceCertificate;
    try {
      ({ certificate } = await readMlsKeyPackage(kp.keyPackage, scope));
    } catch {
      return "unreadable";
    }
    if (certificate.deviceId !== kp.deviceId) return "refused";
    return (await pins.personOf(conversationId, certificate.personPublicKey)) === kp.serverUserId ? "ok" : "refused";
  }

  // ── Opening and joining ─────────────────────────────────────────────

  /** "open" when this device has the group, "exists" when somebody else made it first. */
  async function openGroup(conversationId: string): Promise<"open" | "exists"> {
    if (await store.loadGroup(conversationId)) return "open";
    const d = await ownDevice();
    const state = await createMlsGroup(d, trustFor(conversationId));
    const rec: MlsGroupRecord = {
      conversationId,
      groupId: groupIdOf(state),
      state: encodeMlsGroupState(state),
      cursor: 0,
      joinedEpoch: 0,
    };
    // Saved before the server hears of it, so a crash can't leave a group nobody holds.
    await store.saveGroup(rec);
    const r = await transport.createGroup({ conversationId, groupId: rec.groupId });
    if (r.ok) return "open";
    await store.deleteGroup(conversationId);
    if (r.error === "group_exists") return "exists";
    throw refused("Creating the group", r);
  }

  function waitForWelcome(conversationId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const list = welcomeWaiters.get(conversationId) ?? [];
        welcomeWaiters.set(conversationId, list.filter((w) => w !== done));
        reject(new MlsDriverError("waiting_for_welcome", "The group exists and this device hasn't been added yet."));
      }, options.welcomeWaitMs ?? WELCOME_WAIT_MS);
      welcomeWaiters.set(conversationId, [...(welcomeWaiters.get(conversationId) ?? []), done]);
    });
  }

  /** For the next device of either person to join by itself. An old server has nowhere to keep it. */
  async function publishGroupInfo(open: Open): Promise<void> {
    if (!transport.putGroupInfo) return;
    try {
      const groupInfo = await mlsGroupInfoForJoining(open.state);
      await transport.putGroupInfo({ conversationId: open.rec.conversationId, deviceId: (await ownDevice()).deviceId, groupInfo });
    } catch {
      // A stale epoch or an old server: the next commit uploads one again.
    }
  }

  /* Joins from the GroupInfo a member left, with nobody else online (GRYT-1859). False when
     there's none, it's behind, or this server can't: then the device asks to be added. */
  async function joinByItself(conversationId: string): Promise<boolean> {
    if (!transport.getGroupInfo) return false;
    const d = await ownDevice();
    const got = await transport.getGroupInfo({ conversationId, deviceId: d.deviceId }).catch(() => null);
    if (!got?.ok) return false;
    return run(conversationId, async () => {
      if (await store.loadGroup(conversationId)) return true;
      let joined: { state: MlsGroupState; commit: Uint8Array };
      try {
        joined = await joinMlsGroupExternally({ groupInfo: got.groupInfo, device: d, trust: trustFor(conversationId) });
      } catch {
        return false;
      }
      // A group this device holds anywhere isn't joined again, nor one it dropped at or past this epoch.
      const groupId = groupIdOf(joined.state);
      if ((await store.listGroups()).some((g) => g.groupId === groupId)) return false;
      // The join's own commit is one epoch past the GroupInfo it came from.
      if (await belowFloor(groupId, epochOf(joined.state) - 1)) return false;
      const r = await transport.commit({ conversationId, deviceId: d.deviceId, commit: joined.commit });
      if (!r.ok) return false;
      const open: Open = {
        rec: { conversationId, groupId: groupIdOf(joined.state), state: new Uint8Array(), cursor: r.seq, joinedEpoch: epochOf(joined.state) },
        state: joined.state,
      };
      await save(open);
      await notePeople(conversationId, joined.state);
      reconciled.delete(conversationId);
      left.delete(conversationId);
      events.onJoined?.({ conversationId, groupId: open.rec.groupId });
      void publishGroupInfo(open);
      return true;
    });
  }

  /* Nobody left in the group can add anyone, so this device starts a new one; others follow (core#48).
     With no GroupInfo (a group from before GRYT-1859) the server decides from dates (GRYT-2138). */
  async function rebuild(conversationId: string): Promise<boolean> {
    const replace = transport.replaceGroup;
    if (!replace) return false;
    const d = await ownDevice();
    const got = transport.getGroupInfo ? await transport.getGroupInfo({ conversationId, deviceId: d.deviceId }).catch(() => null) : null;
    const listed = await transport.listDevices({ conversationId });
    const log = listed.ok ? await transport.fetchLog({ conversationId, after: 0, limit: 1 }) : null;
    if (!listed.ok || !log?.ok || !log.group) return false;
    if (got?.ok && mlsGroupInfoDeviceIds(got.groupInfo, scope).some((id) => listed.devices.some((x) => x.deviceId === id))) return false;
    const oldGroupId = log.group.groupId;
    return run(conversationId, async () => {
      if (await store.loadGroup(conversationId)) return true;
      const state = await createMlsGroup(d, trustFor(conversationId));
      const open: Open = {
        rec: { conversationId, groupId: groupIdOf(state), state: encodeMlsGroupState(state), cursor: 0, joinedEpoch: 0 },
        state,
      };
      await store.saveGroup(open.rec);
      const r = await replace({ conversationId, deviceId: d.deviceId, oldGroupId, groupId: open.rec.groupId });
      if (!r.ok) {
        await store.deleteGroup(conversationId);
        return false;
      }
      void publishGroupInfo(open);
      return true;
    });
  }

  async function diagnose(conversationId: string): Promise<MlsDmDiagnostics> {
    const d = device ?? (await store.loadDevice());
    const rec = await store.loadGroup(conversationId);
    let inGroup: MlsDmDiagnostics["inGroup"] = null;
    let epoch = -1;
    if (rec) {
      try {
        const state = decodeMlsGroupState(rec.state, trustFor(conversationId));
        epoch = epochOf(state);
        inGroup = mlsGroupMembers(state, scope).map((m) => ({
          deviceId: m.certificate.deviceId,
          name: m.certificate.deviceName,
          thisDevice: m.certificate.deviceId === d?.deviceId,
        }));
      } catch {
        inGroup = null;
      }
    }
    const listed = await transport.listDevices({ conversationId }).catch(() => null);
    return {
      deviceId: d?.deviceId ?? null,
      registered,
      group: rec ? { groupId: rec.groupId, epoch, cursor: rec.cursor, joinedEpoch: rec.joinedEpoch } : null,
      inGroup,
      listed: listed?.ok ? listed.devices : null,
      left: left.has(conversationId),
      unjoinable: unjoinable.has(conversationId),
      askedAt: asked.get(conversationId) ?? null,
    };
  }

  /* Only a member can add a device, so one that's out asks the members' apps to. An old
     server doesn't answer, which is why nothing waits on it. */
  async function askToBeAdded(conversationId: string, force = false): Promise<void> {
    events.onGroupLost?.({ conversationId, reason: "not_added" });
    if (!transport.requestAdd || (!force && Date.now() - (asked.get(conversationId) ?? 0) < ASK_AGAIN_MS)) return;
    asked.set(conversationId, Date.now());
    const r = await transport.requestAdd({ conversationId, deviceId: (await ownDevice()).deviceId });
    if (!r.ok) throw refused("Asking to be added", r);
  }

  function notAddedLater(conversationId: string): void {
    setTimeout(() => {
      if (stopped || left.has(conversationId) || unjoinable.has(conversationId)) return;
      void store
        .loadGroup(conversationId)
        .then(async (rec) => {
          if (!rec && !(await joinByItself(conversationId))) await askToBeAdded(conversationId);
        })
        .catch(() => undefined);
    }, NOT_ADDED_GRACE_MS);
  }

  async function ensureOpen(conversationId: string): Promise<void> {
    if ((await run(conversationId, () => openGroup(conversationId))) === "open") return;
    await takeWaitingWelcomes();
    if (await store.loadGroup(conversationId)) return;
    if (unjoinable.has(conversationId)) {
      throw new MlsDriverError("peer_unverified", "This device was added, and a member's key isn't pinned here to join with.");
    }
    if (await joinByItself(conversationId)) return;
    if (await rebuild(conversationId)) return;
    void askToBeAdded(conversationId).catch(() => undefined);
    await waitForWelcome(conversationId);
  }

  /** "joined", "not_ours" (ack it and forget it), or "retry" (keep it for next time). */
  async function joinFrom(w: MlsWelcomeDelivery): Promise<{ result: "joined" | "not_ours" | "retry"; usedLastResort?: boolean }> {
    const conversationId = w.conversationId;
    if (!conversationId) return { result: "not_ours" };
    let kp: MlsKeyPackageRecord | null = null;
    try {
      for (const ref of mlsWelcomeRefs(w.data)) if ((kp = await store.getKeyPackage(ref))) break;
    } catch {
      return { result: "not_ours" };
    }
    if (!kp) return { result: "not_ours" };

    // Already held, here or under another conversation.
    if ((await store.listGroups()).some((g) => g.groupId === w.groupId)) return { result: "not_ours" };

    let state: MlsGroupState;
    try {
      state = await joinMlsGroup(w.data, kp.keyPackage, kp.privatePackage, trustFor(conversationId));
    } catch {
      return { result: "retry" };
    }
    const people = new Set(await peopleIn(conversationId, state));
    if (groupIdOf(state) !== w.groupId || people.has(null) || people.size > 2 || !people.has(self) || (await belowFloor(w.groupId, epochOf(state)))) {
      return { result: "not_ours" };
    }

    const open: Open = {
      rec: { conversationId, groupId: w.groupId, state: new Uint8Array(), cursor: 0, joinedEpoch: epochOf(state) },
      state,
    };
    await save(open);
    if (!kp.lastResort) await store.deleteKeyPackage(kp.ref);
    await notePeople(conversationId, state);
    await catchUp(open);
    return { result: "joined", usedLastResort: kp.lastResort };
  }

  /** "retry" when it's kept for later, else whether it used a last-resort package. */
  async function takeWelcome(w: MlsWelcomeDelivery): Promise<"retry" | "done" | "used_last_resort"> {
    const d = await ownDevice();
    if (w.deviceId !== d.deviceId || !w.conversationId) return "retry";
    const conversationId = w.conversationId;
    const { result, usedLastResort } = await run(conversationId, () => joinFrom(w));
    if (result === "retry") {
      unjoinable.add(conversationId);
      return "retry";
    }
    await transport.ackWelcomes({ deviceId: d.deviceId, welcomeIds: [w.welcomeId] });
    if (result !== "joined") return "done";
    reconciled.delete(conversationId);
    unjoinable.delete(conversationId);
    left.delete(conversationId);
    events.onJoined?.({ conversationId, groupId: w.groupId });
    for (const done of welcomeWaiters.get(conversationId) ?? []) done();
    welcomeWaiters.delete(conversationId);
    return usedLastResort ? "used_last_resort" : "done";
  }

  async function handleWelcome(w: MlsWelcomeDelivery): Promise<void> {
    // One package was used up, and a used last-resort one gets replaced.
    const outcome = await takeWelcome(w);
    if (outcome !== "retry") await syncAndTopUp(outcome === "used_last_resort");
  }

  /* Sync until nothing waiting can be acted on: a server may hand out ten Welcomes a time,
     and each one taken is acked, so the next sync brings the rest (GRYT-1528). */
  async function takeWaitingWelcomes(): Promise<void> {
    let lastResortUsed = false;
    for (let round = 0; round < 20; round++) {
      const welcomes = await syncAndTopUp(lastResortUsed);
      lastResortUsed = false;
      let taken = 0;
      for (const w of welcomes) {
        const outcome = await takeWelcome(w);
        if (outcome !== "retry") taken += 1;
        if (outcome === "used_last_resort") lastResortUsed = true;
      }
      if (taken === 0) return;
    }
  }

  // ── What the app calls ──────────────────────────────────────────────

  async function send(
    conversationId: string,
    peer: string,
    plaintext: Uint8Array,
    options: { attachmentIds?: readonly string[]; preview?: DmPreview } = {},
  ): Promise<{ seq: number }> {
    const attachmentIds: string[] | undefined = options.attachmentIds?.length ? [...options.attachmentIds] : undefined;
    if (attachmentIds && attachmentIds.length > MAX_ATTACHMENT_IDS) {
      throw new MlsDriverError("too_many_attachments", `At most ${MAX_ATTACHMENT_IDS} files go with one message.`);
    }
    if (!registered) throw new MlsDriverError("no_device", "This device isn't registered for MLS here. Call start() first.");
    if (stopped) throw stoppedError();
    const deadline = Date.now() + giveUpMs;
    const flight: Flight = { conversationId, message: null, seq: null };
    flights.add(flight);
    let rejoined = false;
    try {
      for (;;) {
        try {
          return await sendOnce(flight, peer, plaintext, attachmentIds, options.preview);
        } catch (e) {
          if (e instanceof MlsDriverError && e.code === "not_in_group" && !rejoined && !left.has(conversationId)) {
            rejoined = true;
            continue;
          }
          const why = unreachable(e);
          if (!why || stopped) throw e;
          // Offline waits for the next start(). A timeout goes again soon, as the same bytes.
          if (why === "offline") setWaiting(true);
          await pause(deadline, why === "offline" ? Infinity : RESEND_AFTER_MS);
        }
      }
    } finally {
      flights.delete(flight);
    }
  }

  /* Encrypted at most once, and only once the group is caught up. Every later attempt sends
     the same bytes, which the server takes as a repeat rather than a second message. */
  async function sendOnce(flight: Flight, peer: string, plaintext: Uint8Array, attachmentIds?: string[], preview?: DmPreview): Promise<{ seq: number }> {
    const { conversationId } = flight;
    if (!flight.message) await ensureOpen(conversationId);
    return run(conversationId, async () => {
      const d = await ownDevice();
      const open = await load(conversationId);
      if (!open || !(await catchUp(open))) {
        // A copy that can't follow the log is dead weight: drop it, so the retry joins again.
        if (open && !left.has(conversationId) && !flight.message) await dropGroup(conversationId, open.state);
        throw new MlsDriverError("not_in_group", "This device isn't in that group.");
      }
      if (flight.seq !== null) return { seq: flight.seq };
      if (flight.message) {
        const r = await transport.send({ conversationId, deviceId: d.deviceId, message: flight.message, attachmentIds, previews: flight.previews });
        if (!r.ok) throw refused("Sending", r);
        return { seq: r.seq };
      }
      if (!reconciled.has(conversationId)) await reconcile(open, peer, true);
      const people = await peopleIn(conversationId, open.state);
      if (people.some((p) => p !== self && p !== peer)) {
        throw new MlsDriverError("unexpected_member", "Somebody other than the two of you is in this group.");
      }
      if (!people.includes(peer)) {
        throw new MlsDriverError("peer_unverified", "None of their devices could be added. Is their person key pinned?");
      }
      reconciled.add(conversationId);

      const out = await encryptMlsMessage(open.state, plaintext);
      open.state = out.state;
      // The generation is used up whether or not the send arrives, so the state is saved first.
      await save(open);
      flight.message = out.message;
      flight.previews = preview ? await sealPreviews(conversationId, open.state, d.deviceId, preview) : undefined;
      const r = await transport.send({ conversationId, deviceId: d.deviceId, message: out.message, attachmentIds, previews: flight.previews });
      if (!r.ok) throw refused("Sending", r);
      return { seq: r.seq };
    });
  }

  /* Only to a phone whose preview key its own leaf signed, so the server can't slip in a key of its own.
     Past MAX_PREVIEW_PHONES the rest get the server's "New direct message". */
  async function sealPreviews(conversationId: string, state: MlsGroupState, own: string, preview: DmPreview) {
    const listed = await transport.listDevices({ conversationId }).catch(() => null);
    if (!listed?.ok) return undefined;
    const leaves = new Map(mlsGroupMembers(state, scope).map((m) => [m.certificate.deviceId, m.certificate.leafSignatureKey]));
    const out: { deviceId: string; blob: string }[] = [];
    for (const dev of listed.devices) {
      const leaf = leaves.get(dev.deviceId);
      if (dev.deviceId === own || !leaf || !dev.dmPreviewKey || !dev.dmPreviewSig || out.length >= MAX_PREVIEW_PHONES) continue;
      try {
        const key = base64UrlDecode(dev.dmPreviewKey);
        if (verifyDmPreviewKey(leaf, dev.deviceId, key, dev.dmPreviewSig)) out.push({ deviceId: dev.deviceId, blob: sealDmPreview(key, dev.deviceId, preview) });
      } catch {
        // A malformed key is just a phone without a line.
      }
    }
    return out.length ? out : undefined;
  }

  async function modeFor(conversationId: string, peer: string): Promise<DmSealingMode> {
    const wasSeen = seen.has(peer) || (await pins.seenOnMls(peer));
    if (wasSeen) seen.add(peer);
    if (!capability) {
      return wasSeen ? { kind: "refused", reason: "server_dropped_mls" } : { kind: "sealed-v1", reason: "server_without_mls" };
    }
    let peerOnMls = !!(await store.loadGroup(conversationId));
    if (!peerOnMls) {
      const r = await transport.listDevices({ conversationId });
      if (!r.ok) throw refused("Listing devices", r);
      peerOnMls = r.devices.some((x: MlsDeviceRef) => x.serverUserId === peer);
    }
    if (!peerOnMls) {
      return wasSeen ? { kind: "refused", reason: "peer_left_mls" } : { kind: "sealed-v1", reason: "peer_without_mls" };
    }
    await markSeen(peer);
    return registered ? { kind: "mls" } : { kind: "refused", reason: "no_own_device" };
  }

  async function handleMessage(entry: MlsLogEntry): Promise<void> {
    await run(entry.conversationId, async () => {
      const open = await load(entry.conversationId);
      if (!open) {
        // A message for a group this device isn't in: without this it would show nothing.
        if (entry.kind === "application" && entry.senderDeviceId !== (await ownDevice()).deviceId) notAddedLater(entry.conversationId);
        return;
      }
      if (entry.seq <= open.rec.cursor) return;
      if (entry.seq === open.rec.cursor + 1 && entry.groupId === open.rec.groupId) await applyEntry(open, entry);
      else await catchUp(open);
    });
  }

  /** Adds wait for the next send; a device that's gone is removed straight away. */
  async function handleDevicesChanged(push: { serverUserId: string }): Promise<void> {
    reconciled.clear();
    // One of yours changed, and it may be this one: a sync is how the server says so.
    if (push.serverUserId === self && registered) await transport.sync({ deviceId: (await ownDevice()).deviceId });
    for (const rec of await store.listGroups()) {
      await run(rec.conversationId, async () => {
        const open = await load(rec.conversationId);
        if (!open) return;
        const peer = await peerIn(rec.conversationId, open.state, push.serverUserId);
        if (!peer || (push.serverUserId !== self && push.serverUserId !== peer)) return;
        if (await catchUp(open)) await reconcile(open, peer, false);
      });
    }
  }

  /** Adds whatever is missing, as a send would. Who asked only says which group to look at. */
  async function handleAddRequest(push: { conversationId: string; serverUserId: string; deviceId: string }): Promise<void> {
    if (push.deviceId === (await ownDevice()).deviceId) return;
    await run(push.conversationId, async () => {
      const open = await load(push.conversationId);
      if (!open || !(await catchUp(open))) return;
      const peer = await peerIn(push.conversationId, open.state, push.serverUserId);
      if (!peer || (push.serverUserId !== self && push.serverUserId !== peer)) return;
      await reconcile(open, peer, true);
    });
  }

  /** Names from certificates under your own person key: this device's, your leaves in each group,
      then the last-resort KeyPackage the server lists with each of your devices. */
  async function ownDeviceNames(d: MlsDeviceRecord, listed: MlsListedDevice[]): Promise<Map<string, string>> {
    const wanted = new Set(listed.map((x) => x.deviceId));
    const mine = readDeviceCertificate(d.certificate, scope);
    const names = new Map([[mine.deviceId, mine.deviceName]]);
    const unnamed = () => [...wanted].some((id) => !names.has(id));
    for (const rec of await store.listGroups()) {
      if (!unnamed()) break;
      let members: ReturnType<typeof mlsGroupMembers>;
      try {
        members = mlsGroupMembers(decodeMlsGroupState(rec.state, trustFor(rec.conversationId)), scope);
      } catch {
        continue;
      }
      for (const { certificate: c } of members) {
        if (wanted.has(c.deviceId) && !names.has(c.deviceId) && sameBytes(c.personPublicKey, mine.personPublicKey)) {
          names.set(c.deviceId, c.deviceName);
        }
      }
    }
    // Checked here, not trusted: a package that doesn't verify, or isn't under your person key, names nothing.
    for (const x of listed) {
      if (names.has(x.deviceId) || !x.lastResortKeyPackage) continue;
      try {
        const bytes = x.lastResortKeyPackage instanceof Uint8Array ? x.lastResortKeyPackage : new Uint8Array(x.lastResortKeyPackage);
        const { certificate: c } = await readMlsKeyPackage(bytes, scope);
        if (c.deviceId === x.deviceId && sameBytes(c.personPublicKey, mine.personPublicKey)) names.set(x.deviceId, c.deviceName);
      } catch {
        // Expired or malformed: the device stays unnamed rather than misnamed.
      }
    }
    return names;
  }

  async function ownDevices(): Promise<MlsOwnDevice[]> {
    const r = await transport.listDevices({});
    if (!r.ok) throw refused("Listing devices", r);
    const d = await ownDevice();
    const listed = r.devices.filter((x) => x.serverUserId === self);
    const names = await ownDeviceNames(d, listed);
    return listed.map((x) => ({
      serverUserId: x.serverUserId,
      deviceId: x.deviceId,
      name: names.get(x.deviceId) ?? null,
      addedAt: x.createdAt ?? null,
      lastSeenAt: x.lastSeenAt ?? null,
      thisDevice: x.deviceId === d.deviceId,
    }));
  }

  // ── Pairing ─────────────────────────────────────────────────────────

  async function groupPositions(): Promise<MlsGroupPosition[]> {
    const out: MlsGroupPosition[] = [];
    for (const rec of await store.listGroups()) {
      const pos = await run(rec.conversationId, async () => {
        const open = await load(rec.conversationId);
        return open && { conversationId: open.rec.conversationId, groupId: open.rec.groupId, seq: open.rec.cursor, epoch: epochOf(open.state) };
      });
      if (pos) out.push(pos);
    }
    return out;
  }

  /** A claimed package for `deviceId`, checked to be yours under your own person key. Null when the server has none. */
  async function claimOwn(conversationId: string, deviceId: string, ownPersonKey: Uint8Array): Promise<Uint8Array | null> {
    const d = await ownDevice();
    // One more claim when the first package won't read, as with a peer's.
    for (let round = 0; round < 2; round++) {
      const claim = await transport.claimKeyPackages({ conversationId, deviceId: d.deviceId, devices: [{ serverUserId: self, deviceId }] });
      if (!claim.ok) throw refused("Claiming KeyPackages", claim);
      const kp = claim.keyPackages.find((k) => k.serverUserId === self && k.deviceId === deviceId);
      if (!kp) return null;
      let certificate: DeviceCertificate;
      try {
        ({ certificate } = await readMlsKeyPackage(kp.keyPackage, scope));
      } catch {
        continue;
      }
      if (certificate.deviceId !== deviceId || !sameBytes(certificate.personPublicKey, ownPersonKey)) {
        throw new MlsDriverError("not_own_device", "That device's certificate isn't signed by your person key.");
      }
      return kp.keyPackage;
    }
    return null;
  }

  async function addOwnDeviceTo(conversationId: string, deviceId: string, ownPersonKey: Uint8Array): Promise<MlsOwnDeviceAdd> {
    const open = await load(conversationId);
    const result = (outcome: MlsOwnDeviceAdd["outcome"], error?: string): MlsOwnDeviceAdd => {
      const j = joins.get(conversationId)?.get(deviceId);
      const add = outcome === "failed" || !j ? null : { seq: j.seq, epoch: j.epoch };
      return { conversationId, groupId: open?.rec.groupId ?? "", outcome, add, ...(error ? { error } : {}) };
    };
    if (!open || !(await catchUp(open))) return result("failed", "not_in_group");
    const inTree = (s: MlsGroupState) => mlsGroupMembers(s, scope).some((m) => m.certificate.deviceId === deviceId);
    const settled = () => result(joins.get(conversationId)?.get(deviceId)?.byThisDevice ? "added" : "added_by_other");
    if (inTree(open.state)) return settled();

    let full = false;
    for (let round = 0; round < 2 && !inTree(open.state); round++) {
      const keyPackage = await claimOwn(conversationId, deviceId, ownPersonKey);
      if (!keyPackage) return result("failed", "no_key_package");
      let stale = false;
      await commitWithRetry(open, async (s) => {
        if (inTree(s)) return null;
        const mine = mlsGroupMembers(s, scope).filter((m) => sameBytes(m.certificate.personPublicKey, ownPersonKey));
        if ((full = mine.length >= MLS_MAX_DEVICES_PER_PERSON)) return null;
        try {
          return await addMlsMembers(s, [keyPackage]);
        } catch {
          stale = true;
          return null;
        }
      });
      if (!stale) break;
    }
    if (inTree(open.state)) return settled();
    return result("failed", full ? "too_many_devices" : "no_key_package");
  }

  async function addOwnDevice(deviceId: string, options: MlsAddOwnDeviceOptions = {}): Promise<MlsOwnDeviceAdd[]> {
    const d = await ownDevice();
    const listed = await transport.listDevices({});
    if (!listed.ok) throw refused("Listing devices", listed);
    if (deviceId === d.deviceId || !listed.devices.some((x) => x.serverUserId === self && x.deviceId === deviceId)) {
      throw new MlsDriverError("not_own_device", "The server doesn't list that device as one of yours.");
    }
    const ownPersonKey = readDeviceCertificate(d.certificate, scope).personPublicKey;

    const ids = (await store.listGroups()).map((r) => r.conversationId);
    const first = (options.order ?? []).filter((id) => ids.includes(id));
    const ordered = [...new Set([...first, ...ids])];
    const results: MlsOwnDeviceAdd[] = new Array(ordered.length);
    let done = 0;
    let next = 0;
    // Each group is its own commit, so a few go at once; `order` still decides which start first.
    const worker = async () => {
      while (next < ordered.length) {
        const i = next++;
        const conversationId = ordered[i];
        let result: MlsOwnDeviceAdd;
        try {
          result = await run(conversationId, () => addOwnDeviceTo(conversationId, deviceId, ownPersonKey));
        } catch (e) {
          if (e instanceof MlsDriverError && e.code === "not_own_device") throw e;
          const groupId = (await store.loadGroup(conversationId))?.groupId ?? "";
          result = { conversationId, groupId, outcome: "failed", add: null, error: e instanceof MlsDriverError ? e.code : "error" };
        }
        results[i] = result;
        options.onProgress?.({ done: ++done, total: ordered.length, result });
      }
    };
    await Promise.all(Array.from({ length: Math.min(OWN_DEVICE_ADDS_AT_ONCE, ordered.length) }, worker));
    return results;
  }

  return {
    async start() {
      await ownDevice();
      if (!capability) return;
      await takeWaitingWelcomes();
      reconciled.clear();
      for (const rec of await store.listGroups()) {
        await run(rec.conversationId, async () => {
          const open = await load(rec.conversationId);
          if (open) await catchUp(open);
        });
      }
      // Caught up, so the sends that waited go now, on top of that.
      setWaiting(false);
      for (const p of [...paused]) p.resume();
    },
    stop() {
      stopped = true;
      for (const p of [...paused]) p.fail(stoppedError());
    },
    modeFor,
    send,
    handleMessage,
    handleWelcome,
    handleDevicesChanged,
    handleAddRequest,
    async requestAdd(conversationId) {
      // Same as a send: a copy that can't follow the log is dropped, so this device joins again.
      const stale = await run(conversationId, async () => {
        const open = await load(conversationId);
        if (!open || left.has(conversationId) || (await catchUp(open))) return false;
        await dropGroup(conversationId, open.state);
        return true;
      });
      if (stale && (await joinByItself(conversationId))) return;
      await askToBeAdded(conversationId, true);
    },
    ownDevices,
    diagnose,
    async removeOwnDevice(deviceId: string) {
      const r = await transport.removeDevice({ deviceId });
      if (!r.ok) throw refused("Removing the device", r);
      await handleDevicesChanged({ serverUserId: self });
    },
    groupPositions,
    addOwnDevice,
  };
}
