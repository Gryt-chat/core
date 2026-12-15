import {
  base64Url,
  base64UrlDecode,
  createPairingKey,
  decodePairingEnvelope,
  decodePairingSessionId,
  formatPairingCode,
  formatPairingQr,
  pairingCommitment,
  startNewDeviceSession,
  type PairingAccount,
  type PairingEmoji,
  type PairingEnvelope,
  type PairingServer,
  type PairingSession,
} from "@gryt/crypto";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";

import { mailbox, openJson, PairingEnded, reasonFor, sealJson, systemClock } from "./channel.ts";
import { createHistoryReceiver } from "./historyReceiver.ts";
import type { HistoryStoreOpener } from "./historyStore.js";
import type {
  HistoryProgress,
  HistorySink,
  PairedServerDevice,
  PairingClock,
  PairingDeviceInfo,
  PairingEndReason,
  PairingOidc,
  PairingStorage,
  PairingTokens,
} from "./interfaces.js";
import type { PairingRelay } from "./relayClient.js";

export type NewDeviceState =
  | { phase: "idle" }
  | { phase: "opening" }
  /** `renewed` says why this is a fresh QR: the last one ran out, or A never approved. */
  | { phase: "showing"; qr: string; code: string; expiresAt: number; renewed?: "expired" | "timed_out" }
  /** `matched` once this device's user said the pictures match; nothing is kept before that. */
  | { phase: "comparing"; emoji: readonly PairingEmoji[]; deadline: number; matched: boolean }
  | { phase: "signing_in"; username: string; from: string }
  /** Everything is written. The app joins `servers`, publishes KeyPackages, then calls `ready`. */
  | { phase: "joining"; servers: PairingServer[]; from: string }
  | { phase: "linked"; from: string }
  | { phase: "done"; from: string }
  | { phase: "ended"; reason: PairingEndReason; detail?: string };

export interface NewDeviceOptions {
  relay: PairingRelay;
  device: PairingDeviceInfo;
  storage: PairingStorage;
  oidc: PairingOidc;
  clock?: PairingClock;
  /** Only for a server with its own auth server: goes in the QR for A to check against its own. */
  relayOrigin?: string;
  approvalMs?: number;
  /** N's archive. Without it, history A sends is left where A put it. */
  history?: HistorySink;
  /** Opens the server the envelope names for the history. Without it, no history comes across. */
  historyStore?: HistoryStoreOpener;
  /** This device's archive scope for a server. A's records are refiled under it, since the
      desktop files by server key and the phone by host. */
  localScope?: (host: string) => string;
}

function refiled(sink: HistorySink, servers: PairingServer[], localScope?: (host: string) => string): HistorySink {
  if (!localScope) return sink;
  const hosts = new Map<string, string>(servers.map((s) => [s.scope, s.host]));
  // Asked per batch: the desktop's scope needs the server's key, pinned only once it has joined.
  return {
    put: (records) => sink.put(records.map((r) => {
      const host = hosts.get(r.scope);
      return host === undefined ? r : { ...r, scope: localScope(host) };
    })),
  };
}

export interface NewDevicePairing {
  readonly state: NewDeviceState;
  subscribe(listener: (state: NewDeviceState) => void): () => void;
  /** Null until the envelope brings a history key, or with no sink. */
  readonly history: HistoryProgress | null;
  /** True when A had servers but sent no history, so the old messages stay on A. */
  readonly historyLeftBehind: boolean;
  subscribeHistory(listener: (progress: HistoryProgress) => void): () => void;
  start(): void;
  /** In `joining`: N's device on each server, once its KeyPackages are up. */
  ready(devices: PairedServerDevice[]): Promise<void>;
  cancel(): Promise<void>;
  /** "They don't match": the same as cancel, with a reason that says the link may be tampered with. */
  mismatch(): Promise<void>;
  /** "They match", in `comparing`. */
  match(): void;
}

export const PAIRING_APPROVAL_MS = 60_000;
const PAIRING_OIDC_SCOPE = "openid profile email offline_access";

type Renewal = "expired" | "timed_out";

/** N: shows the QR and code, checks the emoji, opens the envelope, signs in, then says ready. */
export function createNewDevicePairing(options: NewDeviceOptions): NewDevicePairing {
  const { relay, device, storage, oidc } = options;
  const clock = options.clock ?? systemClock;
  const approvalMs = options.approvalMs ?? PAIRING_APPROVAL_MS;
  const listeners = new Set<(state: NewDeviceState) => void>();
  const abort = new AbortController();
  let state: NewDeviceState = { phase: "idle" };
  let current: { id: string; token: string; box: ReturnType<typeof mailbox>; session?: PairingSession } | null = null;
  let receiver: ReturnType<typeof createHistoryReceiver> | null = null;
  let history: HistoryProgress | null = null;
  let historyLeftBehind = false;
  let matched = () => {};
  let untilMatched: Promise<void> = Promise.resolve();
  const historyListeners = new Set<(progress: HistoryProgress) => void>();
  const setHistory = (progress: HistoryProgress) => {
    history = progress;
    for (const l of historyListeners) l(progress);
  };

  const set = (next: NewDeviceState) => {
    if (state.phase === "ended" || state.phase === "done") return;
    state = next;
    for (const l of listeners) l(state);
  };
  const closeQuietly = () => (current ? relay.close(current.id, current.token).catch(() => undefined) : undefined);
  const end = async (reason: PairingEndReason, detail?: string) => {
    if (state.phase === "ended" || state.phase === "done") return;
    set(detail ? { phase: "ended", reason, detail } : { phase: "ended", reason });
    abort.abort();
    current?.session?.close();
    await closeQuietly();
  };

  async function attempt(renewed?: Renewal): Promise<Renewal | PairingEnvelope> {
    set({ phase: "opening" });
    const key = createPairingKey();
    const created = await relay.create(base64Url(pairingCommitment(key.publicKey)));
    const sessionId = decodePairingSessionId(created.id);
    if (!sessionId) throw new PairingEnded("relay_error");
    const box = mailbox(relay, created.id, created.token, clock);
    current = { id: created.id, token: created.token, box };
    if (abort.signal.aborted) {
      await closeQuietly();
      throw new PairingEnded("cancelled");
    }

    const expiresAt = Date.parse(created.expiresAt);
    const qr = formatPairingQr({ sessionId, publicKey: key.publicKey, relayOrigin: options.relayOrigin });
    set({ phase: "showing", qr, code: formatPairingCode(created.code), expiresAt, ...(renewed ? { renewed } : {}) });

    // No local deadline: the relay's clock decides, and its 410 is what renews the QR.
    const claim = await box.next(abort.signal).catch((e) => {
      if (reasonFor(e) === "expired") return null;
      throw e;
    });
    if (!claim) return "expired";
    if (claim.type !== "claim" || !claim.pkA) throw new PairingEnded("tampered");
    let session: PairingSession;
    try {
      session = current.session = startNewDeviceSession(key, { sessionId, approverPublicKey: base64UrlDecode(claim.pkA) });
    } catch {
      throw new PairingEnded("tampered");
    }

    await relay.post(created.id, created.token, { type: "reveal", pkN: base64Url(key.publicKey) });
    const deadline = clock.now() + approvalMs;
    await relay.post(created.id, created.token, { type: "sealed", body: sealJson(session, { t: "hello", ...device, deadline }) });
    untilMatched = new Promise<void>((resolve) => (matched = resolve));
    set({ phase: "comparing", emoji: session.emoji, deadline, matched: false });

    const sealed = await box.next(abort.signal, deadline);
    if (!sealed || clock.now() > deadline) {
      session.close();
      await closeQuietly();
      return "timed_out";
    }
    try {
      if (sealed.type !== "sealed" || !sealed.body) throw new Error();
      return decodePairingEnvelope(session.open(base64UrlDecode(sealed.body)));
    } catch (e) {
      throw new PairingEnded(e instanceof Error && /newer version/.test(e.message) ? "newer_version" : "tampered");
    }
  }

  // attempt() sets both before signIn, run's history step or linked can run.
  const paired = () => {
    if (!current?.session) throw new Error("No pairing session yet.");
    return { ...current, session: current.session };
  };

  async function signIn(account: PairingAccount, from: string): Promise<PairingTokens> {
    const { id, token, box, session } = paired();
    set({ phase: "signing_in", username: account.username, from });
    const verifier = base64Url(randomBytes(32));
    const auth = await oidc.deviceAuthorization({
      issuer: account.issuer,
      clientId: account.clientId,
      scope: PAIRING_OIDC_SCOPE,
      codeChallenge: base64Url(sha256(new TextEncoder().encode(verifier))),
      codeChallengeMethod: "S256",
      nonce: session.keycloakNonce,
    });
    await relay.post(id, token, { type: "sealed", body: sealJson(session, { t: "user_code", userCode: auth.userCode }) });

    // A sends nothing more here, so anything from the relay (a close, most likely) stops the polling.
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    abort.signal.addEventListener("abort", onAbort, { once: true });
    let failure: unknown = null;
    box.next(stop.signal).then(
      () => ((failure = new PairingEnded("tampered")), stop.abort()),
      (e) => (stop.signal.aborted ? undefined : ((failure = e), stop.abort())),
    );
    try {
      let interval = (auth.interval ?? 5) * 1000;
      for (const until = clock.now() + auth.expiresIn * 1000; clock.now() < until; ) {
        await clock.sleep(interval, stop.signal).catch(() => {
          throw failure ?? new PairingEnded("cancelled");
        });
        const polled = await oidc.deviceToken({
          issuer: account.issuer,
          clientId: account.clientId,
          deviceCode: auth.deviceCode,
          codeVerifier: verifier,
        });
        if (failure) throw failure;
        if (polled.status === "ok") return checkIdToken(polled.tokens, account, session.keycloakNonce);
        // RFC 8628's own two terminal errors, plus what auth#46 leaves behind when A's approve
        // endpoint refuses the code: either way N's device grant sees it as denied.
        if (polled.status === "denied") throw new PairingEnded("access_denied");
        if (polled.status === "expired") throw new PairingEnded("expired_token");
        if (polled.status === "slow_down") interval += 5000;
        // Anything else is "pending": keep polling.
      }
      throw new PairingEnded("sign_in_failed");
    } finally {
      stop.abort();
      abort.signal.removeEventListener("abort", onAbort);
    }
  }

  async function run() {
    try {
      let outcome = await attempt();
      while (typeof outcome === "string") outcome = await attempt(outcome);
      const envelope = outcome;
      await new Promise<void>((resolve, reject) => {
        if (abort.signal.aborted) return reject(new PairingEnded("cancelled"));
        abort.signal.addEventListener("abort", () => reject(new PairingEnded("cancelled")), { once: true });
        void untilMatched.then(resolve);
      });
      const tokens = envelope.account ? await signIn(envelope.account, envelope.from) : null;
      await storage.commit(envelope, tokens);
      const held = envelope.history;
      // History only ever comes from a server the envelope names; an older A's relay copy is left there.
      if (held?.host && held.transfer && options.history && options.historyStore) {
        receiver = createHistoryReceiver({
          store: options.historyStore(held.host, held.transfer),
          key: held.key, sink: refiled(options.history, envelope.servers, options.localScope), clock, signal: abort.signal, onProgress: setHistory,
        });
        receiver.listManifest(held.manifest.chunks);
      } else if (envelope.servers.length > 0) {
        historyLeftBehind = true;
      }
      set({ phase: "joining", servers: envelope.servers, from: envelope.from });
    } catch (e) {
      if (!abort.signal.aborted) await end(reasonFor(e));
    }
  }

  /** Reads A's history messages until every chunk is in, or A closing is the finish. */
  async function linked(from: string) {
    const { box, session } = paired();
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    abort.signal.addEventListener("abort", onAbort, { once: true });
    let failed: unknown = null;
    receiver?.done.then(onAbort, (e: unknown) => ((failed = e ?? new Error("History stopped.")), onAbort()));
    try {
      for (;;) {
        const body = openJson(session, await box.next(stop.signal), "history");
        if (receiver) receiver.list(body);
        // No sink here: nothing to fetch, so A's last message is the finish.
        else if (body.final === true) throw (stop.abort(), new Error("finished"));
      }
    } catch (e) {
      if (abort.signal.aborted) return;
      if (failed) return end("history_failed", failed instanceof Error ? failed.message : String(failed));
      if (stop.signal.aborted) {
        set({ phase: "done", from });
        session?.close();
        return void (await closeQuietly());
      }
      const reason = reasonFor(e);
      if (reason !== "cancelled_by_other" && reason !== "expired") return end(reason);
      receiver?.abandon();
      set({ phase: "done", from });
      session?.close();
    } finally {
      abort.signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    get state() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get history() {
      return history;
    },
    get historyLeftBehind() {
      return historyLeftBehind;
    },
    subscribeHistory(listener) {
      historyListeners.add(listener);
      return () => void historyListeners.delete(listener);
    },
    start() {
      if (state.phase !== "idle") throw new Error("This pairing has started already.");
      void run();
    },
    async ready(devices) {
      if (state.phase !== "joining" || !current?.session) throw new Error("Not waiting to join.");
      const { from } = state;
      const body = sealJson(current.session, { t: "ready", devices: devices.map(({ host, deviceId }) => ({ host, deviceId })) });
      try {
        await relay.post(current.id, current.token, { type: "sealed", body });
      } catch (e) {
        // A closed before N got here: say so, rather than sit on "joining" with nothing listening.
        await end(reasonFor(e));
        throw e;
      }
      set({ phase: "linked", from });
      void linked(from);
    },
    cancel: () => end("cancelled"),
    mismatch: () => end("mismatch"),
    match() {
      if (state.phase !== "comparing") throw new Error("Not comparing.");
      matched();
      set({ ...state, matched: true });
    },
  };
}

/** Straight from the token endpoint over TLS, so the claims are read, not the signature (OIDC Core 3.1.3.7). */
function checkIdToken(tokens: PairingTokens, account: PairingAccount, nonce: string): PairingTokens {
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(tokens.idToken.split(".")[1] ?? "")));
  } catch {
    throw new PairingEnded("sign_in_failed");
  }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.nonce !== nonce || claims.iss !== account.issuer || !aud.includes(account.clientId)) {
    throw new PairingEnded("tampered");
  }
  if (claims.sub !== account.sub) throw new PairingEnded("wrong_account");
  return tokens;
}
