import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addMlsMembers,
  asIdentityScope,
  base64Url,
  createMlsDevice,
  decodeMlsGroupState,
  derivePersonKeyPair,
  encryptMlsMessage,
  generateDmPreviewKeyPair,
  generateMlsKeyPackage,
  joinMlsGroup,
  mlsGroupInfo,
  mlsGroupMembers,
  openAttachment,
  openDmPreview,
  sealAttachment,
  signDmPreviewKey,
  pinPeerKey,
  pinPersonKey,
  readMlsKeyPackage,
  type PeerPin,
  type VerifiedDmKeyBinding,
  type VerifiedPersonKeyBinding,
} from "@gryt/crypto";

import { FakeDeliveryService, MemoryMlsStore } from "./deliveryService.fake.ts";
import { decodeMlsDmContent, encodeMlsDmContent } from "./content.ts";
import { createMlsDmDriver, MlsDriverError } from "./dmDriver.ts";
import type { MlsDecryptedMessage, MlsServerCapability } from "./interfaces.ts";
import { mlsPinsFromPeerPins } from "./pins.ts";

const SCOPE = asIdentityScope("srv:driver-test");
const CAPABILITY: MlsServerCapability = { version: 1, ciphersuites: [1], retentionDays: 30 };
const DAY = 86_400;
const seedOf = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (i * n + n) % 251);
const SEEDS: Record<string, Uint8Array> = { kari: seedOf(3), mia: seedOf(5), mallory: seedOf(7) };
const text = (s: string) => new TextEncoder().encode(s);
const personKeyOf = (who: string) => derivePersonKeyPair(SEEDS[who], SCOPE).publicKey;

/* The pins evaluateMemberKeys would have written from the member list; bindings stand in as checked. */
function pinStore(people: string[], withPersonKey: string[]) {
  let pins: Record<string, PeerPin> = {};
  const store = { read: () => structuredClone(pins), write: (p: Record<string, PeerPin>) => void (pins = structuredClone(p)) };
  const pinPerson = (who: string) =>
    pinPersonKey(store, SCOPE, who, { personPublicKey: personKeyOf(who), identityThumbprint: `id-${who}`, scope: SCOPE, signedAt: 0 } as VerifiedPersonKeyBinding);
  for (const who of people) {
    pinPeerKey(store, SCOPE, who, { dmPublicKey: new Uint8Array(32), identityThumbprint: `id-${who}` } as VerifiedDmKeyBinding);
    if (withPersonKey.includes(who)) pinPerson(who);
  }
  return { store, pinPerson };
}

type DeviceOptions = {
  seed?: Uint8Array;
  capability?: MlsServerCapability | null;
  unpinned?: string[];
  store?: MemoryMlsStore;
  sendGiveUpMs?: number;
  /** Names of the devices `newDevice` was asked for. */
  made?: string[];
};

function device(fake: FakeDeliveryService, who: string, name: string, opts: DeviceOptions = {}) {
  const store = opts.store ?? new MemoryMlsStore();
  const removed: number[] = [];
  const waiting: boolean[] = [];
  const messages: MlsDecryptedMessage[] = [];
  const lost: { conversationId: string; reason: string }[] = [];
  const undecryptable: { conversationId: string; seq: number; reason: string }[] = [];
  const seen = new Set<string>();
  const others = Object.keys(SEEDS).filter((p) => p !== who);
  const pins = pinStore(others, others.filter((p) => !opts.unpinned?.includes(p)));
  const seed = opts.seed ?? SEEDS[who];
  const { transport, socket } = fake.connect(who);
  const driver = createMlsDmDriver({
    transport,
    store,
    scope: SCOPE,
    serverUserId: who,
    capability: opts.capability === undefined ? CAPABILITY : opts.capability,
    pins: mlsPinsFromPeerPins({
      store: pins.store,
      scope: SCOPE,
      serverUserId: who,
      ownPersonKey: derivePersonKeyPair(seed, SCOPE).publicKey,
      membersOf: (conversationId) => fake.conversations.get(conversationId) ?? [],
      seen,
    }),
    events: {
      onMessage: (m) => void messages.push(m),
      onGroupLost: (i) => void lost.push(i),
      onUndecryptable: (i) => void undecryptable.push(i),
      onDeviceRemoved: () => void removed.push(Date.now()),
      onWaiting: (w) => void waiting.push(w),
    },
    newDevice: () => {
      opts.made?.push(name);
      return createMlsDevice({ seed, scope: SCOPE, deviceName: name });
    },
    ownPersonKey: derivePersonKeyPair(seed, SCOPE).publicKey,
    sendGiveUpMs: opts.sendGiveUpMs,
  });
  socket.driver = driver;
  const texts = () => messages.map((m) => `${m.senderServerUserId}: ${new TextDecoder().decode(m.plaintext)}`);
  return { driver, store, messages, lost, undecryptable, removed, waiting, seen, socket, transport, texts, pinPerson: pins.pinPerson, pins: pins.store };
}

/* A package for `d` made as if the clock said `at`, put first in line for its device. */
async function stalePackage(fake: FakeDeliveryService, d: ReturnType<typeof device>, who: string, at: number) {
  const kp = await generateMlsKeyPackage(d.store.device!, at);
  const { ref } = await readMlsKeyPackage(kp.keyPackage, SCOPE, at);
  fake.keyPackages.unshift({ ref, serverUserId: who, deviceId: d.store.device!.deviceId, data: kp.keyPackage, lastResort: false, claimed: false });
}

describe("MLS DM driver", () => {
  it("opens a DM between two devices and carries messages both ways", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");

    await kari.driver.start();
    assert.deepEqual(await kari.driver.modeFor(dm, "mia"), { kind: "sealed-v1", reason: "peer_without_mls" });
    assert.equal(fake.keyPackages.filter((k) => !k.lastResort).length, 20);
    assert.equal(fake.keyPackages.filter((k) => k.lastResort).length, 1);

    await mia.driver.start();
    assert.deepEqual(await kari.driver.modeFor(dm, "mia"), { kind: "mls" });
    assert.ok(kari.seen.has("mia"), "seeing Mia's device is recorded through the pin hook");

    await kari.driver.send(dm, "mia", text("hei mia"));
    await fake.settle();
    await mia.driver.send(dm, "kari", text("hei kari"));
    await fake.settle();

    assert.deepEqual(mia.texts(), ["kari: hei mia"]);
    assert.deepEqual(kari.texts(), ["mia: hei kari"]);
    assert.ok(mia.seen.has("kari"));
    assert.equal(fake.groups.get(dm)!.epoch, 1, "one commit added Mia");
    assert.equal(mia.store.keyPackages.size, 20, "the private half of the used package is gone");
  });

  it("adds every device of both people, and each one reads the others", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    for (const d of [laptop, phone, mia]) await d.driver.start();

    await laptop.driver.send(dm, "mia", text("one"));
    await fake.settle();
    await phone.driver.send(dm, "mia", text("two"));
    await fake.settle();
    await mia.driver.send(dm, "kari", text("three"));
    await fake.settle();

    assert.deepEqual(laptop.texts(), ["kari: two", "mia: three"]);
    assert.deepEqual(phone.texts(), ["kari: one", "mia: three"]);
    assert.deepEqual(mia.texts(), ["kari: one", "kari: two"]);
    assert.equal(fake.stats.commits, 1, "both devices went in with one commit");
  });

  it("lets both sides open the DM at once, and one group wins", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();

    await Promise.all([kari.driver.send(dm, "mia", text("from kari")), mia.driver.send(dm, "kari", text("from mia"))]);
    await fake.settle();

    assert.equal(fake.stats.groupExists, 1);
    assert.deepEqual(kari.texts(), ["mia: from mia"]);
    assert.deepEqual(mia.texts(), ["kari: from kari"]);
    assert.equal(kari.store.groups.get(dm)!.groupId, mia.store.groups.get(dm)!.groupId);
  });

  it("retries a commit refused with stale_epoch after catching up", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await laptop.driver.start();
    await mia.driver.start();
    await laptop.driver.send(dm, "mia", text("before"));
    await fake.settle();

    // A new device for Kari: both sides will try to add it on their next send.
    const phone = device(fake, "kari", "phone");
    await phone.driver.start();
    await fake.settle();

    fake.holdCommits(2);
    await Promise.all([laptop.driver.send(dm, "mia", text("laptop")), mia.driver.send(dm, "kari", text("mia"))]);
    await fake.settle();

    assert.equal(fake.stats.staleEpoch, 1, "exactly one of the two commits lost");
    assert.equal(fake.groups.get(dm)!.epoch, 2, "the phone went in once");
    assert.deepEqual(phone.texts().sort(), ["kari: laptop", "mia: mia"]);
    assert.ok(laptop.texts().includes("mia: mia"));
    assert.ok(mia.texts().includes("kari: laptop"));
  });

  it("joins a second device of the same person from a Welcome", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await laptop.driver.start();
    await mia.driver.start();
    await laptop.driver.send(dm, "mia", text("old news"));
    await fake.settle();

    const phone = device(fake, "kari", "phone");
    await phone.driver.start();
    await fake.settle();
    await mia.driver.send(dm, "kari", text("welcome, phone"));
    await fake.settle();
    await phone.driver.send(dm, "mia", text("from the phone"));
    await fake.settle();

    assert.deepEqual(phone.texts(), ["mia: welcome, phone"], "nothing from before it joined, and no errors for it");
    assert.deepEqual(phone.undecryptable, []);
    assert.deepEqual(laptop.texts(), ["mia: welcome, phone", "kari: from the phone"]);
    assert.deepEqual(mia.texts(), ["kari: old news", "kari: from the phone"]);
  });

  it("catches a device up in order after it was away", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await kari.driver.send(dm, "mia", text("0"));
    await fake.settle();

    mia.socket.online = false;
    for (let i = 1; i <= 120; i++) await kari.driver.send(dm, "mia", text(String(i)));
    const phone = device(fake, "kari", "phone");
    await phone.driver.start();
    await fake.settle();
    for (let i = 121; i <= 250; i++) await kari.driver.send(dm, "mia", text(String(i)));
    await fake.settle();
    assert.equal(mia.messages.length, 1);

    mia.socket.online = true;
    await mia.driver.start();
    await fake.settle();

    assert.deepEqual(
      mia.messages.map((m) => Number(new TextDecoder().decode(m.plaintext))),
      Array.from({ length: 251 }, (_, i) => i),
    );
    assert.deepEqual(mia.lost, []);
    await mia.driver.send(dm, "kari", text("back"));
    await fake.settle();
    assert.deepEqual(phone.texts(), [...Array.from({ length: 130 }, (_, i) => `kari: ${i + 121}`), "mia: back"]);
  });

  it("files a message under the device that signed it, and refuses one the log labels otherwise (GRYT-2682)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await kari.driver.send(dm, "mia", text("before"));
    await fake.settle();

    mia.socket.online = false;
    for (const t of ["as mia's own", "as another device", "as another person", "as itself"]) await kari.driver.send(dm, "mia", text(t));
    const [own, other, person] = fake.groups.get(dm)!.log.slice(-4);
    Object.assign(own, { senderServerUserId: "mia", senderDeviceId: mia.store.device!.deviceId });
    other.senderDeviceId = "some-other-device";
    person.senderServerUserId = "mia";

    mia.socket.online = true;
    await mia.driver.start();
    await fake.settle();
    assert.deepEqual(mia.texts(), ["kari: before", "kari: as itself"]);
    assert.deepEqual(mia.undecryptable.map((u) => u.seq), [own.seq, other.seq, person.seq]);
    assert.ok(mia.messages.every((m) => m.senderDeviceId === kari.store.device!.deviceId));

    await kari.driver.send(dm, "mia", text("after"));
    await fake.settle();
    assert.deepEqual(mia.texts().at(-1), "kari: after", "a refused message broke the next one from that device");
  });

  it("doesn't take a peer's leaf that carries this device's id for its own send (GRYT-2682)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await kari.driver.send(dm, "mia", text("before"));
    await fake.settle();

    // The driver never adds a second leaf with an id already in the tree, so this one is added by hand.
    const trust = { scope: SCOPE, trustPersonKey: () => true };
    const state = decodeMlsGroupState(kari.store.groups.get(dm)!.state, trust);
    const twin = createMlsDevice({ seed: SEEDS.kari, scope: SCOPE, deviceName: "twin", deviceId: mia.store.device!.deviceId });
    const kp = await generateMlsKeyPackage(twin);
    const added = await addMlsMembers(state, [kp.keyPackage]);
    const joined = await joinMlsGroup(added.welcome!, kp.keyPackage, kp.privatePackage, trust);
    const sent = await encryptMlsMessage(joined, text("from a leaf with your id"));
    const g = fake.groups.get(dm)!;
    const epoch = Number(mlsGroupInfo(state).epoch);
    for (const [kind, at, data] of [["commit", epoch, added.commit], ["application", epoch + 1, sent.message]] as const) {
      g.log.push({ conversationId: dm, groupId: g.groupId, seq: ++g.headSeq, kind, epoch: at, senderServerUserId: "kari", senderDeviceId: twin.deviceId, data, createdAt: new Date().toISOString() });
    }
    g.epoch = epoch + 1;

    await mia.driver.start();
    await fake.settle();
    assert.deepEqual(mia.texts(), ["kari: before", "kari: from a leaf with your id"]);
  });

  it("removes a device its owner removed, and that device learns it is out", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    for (const d of [laptop, phone, mia]) await d.driver.start();
    await laptop.driver.send(dm, "mia", text("all three"));
    await fake.settle();

    const groupId = phone.store.groups.get(dm)!.groupId;
    await laptop.driver.removeOwnDevice(phone.store.device!.deviceId);
    await fake.settle();
    await mia.driver.send(dm, "kari", text("two left"));
    await fake.settle();

    assert.deepEqual(phone.lost, [{ conversationId: dm, reason: "removed" }]);
    assert.equal(phone.store.groups.size, 0);
    assert.notEqual(phone.store.device!.epochFloors?.[groupId], undefined, "removal recorded no epoch floor");
    assert.deepEqual(phone.texts(), ["kari: all three"]);
    assert.deepEqual(laptop.texts(), ["mia: two left"]);
  });

  it("has your other device take a removed one out, with the peer offline", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    for (const d of [laptop, phone, mia]) await d.driver.start();
    await laptop.driver.send(dm, "mia", text("all three"));
    await fake.settle();

    // A new desktop holds no group, so only the laptop can commit the Remove.
    const desk = device(fake, "kari", "desk");
    await desk.driver.start();
    mia.socket.online = false;
    await desk.driver.removeOwnDevice(phone.store.device!.deviceId);
    await fake.settle();

    assert.deepEqual(phone.lost, [{ conversationId: dm, reason: "removed" }]);
    assert.equal(fake.groups.get(dm)!.log.at(-1)!.senderDeviceId, laptop.store.device!.deviceId);
  });

  it("stops a stolen phone for good once it's removed, online or on reconnect (GRYT-1555)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    for (const d of [laptop, phone, mia]) await d.driver.start();
    await laptop.driver.send(dm, "mia", text("before"));
    await fake.settle();
    const phoneId = phone.store.device!.deviceId;

    // Removed while it's online: the devices push is how it finds out.
    await laptop.driver.removeOwnDevice(phoneId);
    await fake.settle();
    assert.equal(phone.removed.length, 1);
    assert.deepEqual(phone.lost, [{ conversationId: dm, reason: "removed" }]);

    // The same driver asks nothing more of the server.
    const called = fake.callsBy.get(phoneId)!.length;
    await assert.rejects(phone.driver.start(), { code: "device_removed" });
    assert.equal(fake.callsBy.get(phoneId)!.length, called);

    // Reconnecting with its state still there gets one refused sync, and never publishes.
    const reconnected = device(fake, "kari", "phone", { store: phone.store });
    await assert.rejects(reconnected.driver.start(), { code: "device_removed" });
    assert.equal(reconnected.removed.length, 1);
    assert.deepEqual(fake.callsBy.get(phoneId)!.slice(called), ["sync"]);

    await mia.driver.send(dm, "kari", text("after"));
    await fake.settle();
    assert.deepEqual(laptop.texts(), ["mia: after"]);
    assert.deepEqual(phone.texts(), ["kari: before"]);
    assert.deepEqual(fake.welcomes.filter((w) => w.deviceId === phoneId), [], "and nobody adds it back");
  });

  it("lists your own devices with the names their certificates carry", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    for (const d of [laptop, phone, mia]) await d.driver.start();
    await laptop.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    const tablet = device(fake, "kari", "tablet");
    await tablet.driver.start();

    const fromLaptop = await laptop.driver.ownDevices();
    assert.deepEqual(
      fromLaptop.map((d) => [d.name, d.thisDevice]),
      [["laptop", true], ["phone", false], ["tablet", false]],
      "the tablet is in no group yet, so its name comes from the last-resort package (GRYT-1764)",
    );
    assert.ok(fromLaptop.every((d) => d.serverUserId === "kari" && typeof d.addedAt === "string"));
    assert.deepEqual(
      (await tablet.driver.ownDevices()).map((d) => [d.name, d.thisDevice]),
      [["laptop", false], ["phone", false], ["tablet", true]],
    );
  });

  it("names nothing from a package under somebody else's person key (GRYT-1764)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const laptop = device(fake, "kari", "laptop");
    const phone = device(fake, "kari", "phone");
    const intruder = device(fake, "mia", "mia-phone");
    for (const d of [laptop, phone, intruder]) await d.driver.start();
    const phoneId = (await phone.driver.ownDevices()).find((d) => d.thisDevice)!.deviceId;
    const olas = fake.keyPackages.filter((k) => k.serverUserId === "mia" && k.lastResort).at(-1)!;
    // The server swaps in mia's package for kari's phone: the name must not show.
    for (const k of fake.keyPackages) if (k.deviceId === phoneId && k.lastResort) k.data = olas.data;
    const listed = (await laptop.driver.ownDevices()).find((d) => d.deviceId === phoneId);
    assert.equal(listed?.name, null);
  });

  it("never drops back to version 1 once the peer was seen on MLS", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    assert.deepEqual(await kari.driver.modeFor(dm, "mia"), { kind: "mls" });

    // The server hides Mia's device, then stops advertising MLS altogether.
    fake.devices.set("mia", []);
    assert.deepEqual(await kari.driver.modeFor(dm, "mia"), { kind: "refused", reason: "peer_left_mls" });
    const again = device(fake, "kari", "laptop", { capability: null });
    again.seen.add("mia");
    assert.deepEqual(await again.driver.modeFor(dm, "mia"), { kind: "refused", reason: "server_dropped_mls" });
    const fresh = device(fake, "kari", "laptop", { capability: null });
    assert.deepEqual(await fresh.driver.modeFor(dm, "mia"), { kind: "sealed-v1", reason: "server_without_mls" });
  });

  it("won't add a device whose person key isn't the one pinned for that member", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await kari.driver.send(dm, "mia", text("first"));
    await fake.settle();

    // The server slips in a device under Mia's name, certified by Mallory's person key.
    const fakeMia = device(fake, "mia", "not mia", { seed: SEEDS.mallory });
    await fakeMia.driver.start();
    await fake.settle();
    await kari.driver.send(dm, "mia", text("second"));
    await fake.settle();

    assert.equal(fake.groups.get(dm)!.epoch, 1, "no commit added it");
    assert.deepEqual(fakeMia.texts(), []);
    assert.deepEqual(mia.texts(), ["kari: first", "kari: second"]);
  });

  it("takes out a device still on someone's old key once their new key is pinned, and the DM carries on", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const oldMia = device(fake, "mia", "old phone");
    await kari.driver.start();
    await oldMia.driver.start();
    await kari.driver.send(dm, "mia", text("first"));
    await fake.settle();

    // Mia's devices now share her account key, and Kari compared codes for it.
    const accountSeed = seedOf(11);
    const newMia = device(fake, "mia", "new laptop", { seed: accountSeed });
    await newMia.driver.start();
    const pins = kari.pins.read();
    for (const k of Object.keys(pins)) if (k.endsWith(" mia")) delete pins[k];
    kari.pins.write(pins);
    pinPeerKey(kari.pins, SCOPE, "mia", { dmPublicKey: new Uint8Array(32).fill(1), identityThumbprint: "id-mia-new" } as VerifiedDmKeyBinding);
    pinPersonKey(kari.pins, SCOPE, "mia", { personPublicKey: derivePersonKeyPair(accountSeed, SCOPE).publicKey, identityThumbprint: "id-mia-new", scope: SCOPE, signedAt: 1 } as VerifiedPersonKeyBinding);
    await fake.settle();

    await kari.driver.send(dm, "mia", text("second"));
    await fake.settle();
    assert.deepEqual(newMia.texts(), ["kari: second"]);
    assert.deepEqual(oldMia.texts(), ["kari: first"], "the old key reads nothing new");
  });

  it("claims again for a device whose package won't read", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    const oldest = fake.keyPackages.find((k) => k.serverUserId === "mia" && !k.lastResort)!;
    oldest.data = oldest.data.slice(0, -1);

    await kari.driver.send(dm, "mia", text("second try"));
    await fake.settle();
    assert.equal(fake.stats.claims, 2);
    assert.deepEqual(mia.texts(), ["kari: second try"]);
  });

  for (const [label, offset] of [["expired", -40 * DAY], ["not valid yet", 2 * DAY]] as const) {
    it(`claims a fresh package when the first one is ${label}`, async () => {
      const fake = new FakeDeliveryService(SCOPE);
      const dm = fake.dm("kari", "mia");
      const kari = device(fake, "kari", "laptop");
      const mia = device(fake, "mia", "phone");
      await kari.driver.start();
      await mia.driver.start();
      await stalePackage(fake, mia, "mia", Math.floor(Date.now() / 1000) + offset);

      await kari.driver.send(dm, "mia", text("fresh one"));
      await fake.settle();
      assert.equal(fake.stats.claims, 2);
      assert.deepEqual(mia.texts(), ["kari: fresh one"]);
    });
  }

  it("stores each package's expiry and renews a last-resort one close to it", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const mia = device(fake, "mia", "phone");
    await mia.driver.start();
    const now = Math.floor(Date.now() / 1000);
    const records = [...mia.store.keyPackages.values()];
    assert.ok(records.every((k) => k.expiresAt !== undefined && Math.abs(k.expiresAt - (now + 30 * DAY)) < 2 * 3600));

    const last = records.find((k) => k.lastResort)!;
    last.expiresAt = now + 3 * DAY;
    await mia.driver.start();
    const lastResorts = fake.keyPackages.filter((k) => k.lastResort && !k.claimed);
    assert.equal(lastResorts.length, 1);
    assert.notEqual(lastResorts[0].ref, last.ref, "a new last-resort package replaced the old one");
    assert.ok(mia.store.keyPackages.has(last.ref), "the old private half stays for Welcomes already on their way");
  });

  it("won't add a peer whose person key isn't pinned, and will once it is", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop", { unpinned: ["mia"] });
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();

    await assert.rejects(kari.driver.send(dm, "mia", text("x")), (e: unknown) => e instanceof MlsDriverError && e.code === "peer_unverified");
    assert.equal(fake.groups.get(dm)!.epoch, 0);

    kari.pinPerson("mia");
    await kari.driver.send(dm, "mia", text("now pinned"));
    await fake.settle();
    assert.deepEqual(mia.texts(), ["kari: now pinned"]);
  });

  it("keeps a Welcome from a peer it hasn't pinned yet, and joins once it has", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop", { unpinned: ["mia"] });
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();

    await mia.driver.send(dm, "kari", text("hei"));
    await fake.settle();
    assert.equal(kari.store.groups.size, 0);
    assert.equal(fake.welcomes.length, 1, "the Welcome stays on the server");

    kari.pinPerson("mia");
    await kari.driver.start();
    await fake.settle();
    assert.deepEqual(kari.texts(), ["mia: hei"]);
    assert.equal(fake.welcomes.length, 0);
  });

  it("tops KeyPackages back up once fewer than half are left", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const mia = device(fake, "mia", "phone");
    await mia.driver.start();
    fake.keyPackages.filter((k) => !k.lastResort).slice(0, 11).forEach((k) => (k.claimed = true));
    await mia.driver.start();
    assert.equal(fake.keyPackages.filter((k) => !k.lastResort && !k.claimed).length, 20);
    assert.equal(mia.store.keyPackages.size, 32, "claimed packages keep their private half until a Welcome uses it");
  });

  it("reports a gap when the server swept entries this device never read", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await kari.driver.send(dm, "mia", text("seen"));
    await fake.settle();

    mia.socket.online = false;
    await kari.driver.send(dm, "mia", text("swept"));
    await kari.driver.send(dm, "mia", text("kept"));
    fake.dropLogThrough(dm, 3);
    mia.socket.online = true;
    await mia.driver.start();

    assert.deepEqual(mia.texts(), ["kari: seen", "kari: kept"]);
    assert.deepEqual(mia.undecryptable, [{ conversationId: dm, seq: 3, reason: "gap" }]);
  });

  it("keeps every packet to ten binary parts, which is all socket.io takes", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const { transport } = fake.connect("nobody");
    await assert.rejects(
      transport.publishKeyPackages({ deviceId: "d", keyPackages: Array.from({ length: 11 }, () => new Uint8Array(1)) }),
      /too many attachments/,
    );
    fake.stats.mostBinaryParts = 0;

    const mia = device(fake, "mia", "phone");
    await mia.driver.start();
    assert.equal(fake.stats.publishes, 3, "20 packages and a last-resort one, nine at a time");
    assert.equal(fake.keyPackages.length, 21);
    assert.ok(fake.stats.mostBinaryParts <= 10);
  });

  it("sends the upload ids with the message, and the keys inside it", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();

    const file = new TextEncoder().encode("a small file");
    const sealed = sealAttachment({ bytes: file, conversationId: dm, name: "notes.txt", mime: "text/plain" });
    const content = encodeMlsDmContent({ type: "message", id: "m-1", text: "here", attachments: { "upload-1": sealed.meta } });
    const { seq } = await kari.driver.send(dm, "mia", content, { attachmentIds: ["upload-1"] });
    await fake.settle();

    assert.deepEqual(fake.attachmentIds.get(seq), ["upload-1"]);
    const read = decodeMlsDmContent(mia.messages[0].plaintext);
    assert.ok(read?.type === "message" && read.attachments);
    const opened = openAttachment({ ciphertext: sealed.ciphertext, conversationId: dm, meta: read.attachments["upload-1"] });
    assert.deepEqual(opened, file);

    const eleven = Array.from({ length: 11 }, (_, i) => `u${i}`);
    await assert.rejects(kari.driver.send(dm, "mia", content, { attachmentIds: eleven }), (e: unknown) => e instanceof MlsDriverError && e.code === "too_many_attachments");
  });

  it("seals the notification line to each of their phones whose own device signed its key (GRYT-2275)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const phone = device(fake, "mia", "phone");
    const tablet = device(fake, "mia", "tablet");
    await kari.driver.start();
    await phone.driver.start();
    await tablet.driver.start();
    const phoneKey = generateDmPreviewKeyPair();
    const { deviceId, signKey } = phone.store.device!;
    fake.dmPreviewKeys.set(deviceId, { key: base64Url(phoneKey.publicKey), sig: signDmPreviewKey(signKey, deviceId, phoneKey.publicKey) });
    // A key the server made up for the tablet, signed by nothing the tablet holds.
    const forged = generateDmPreviewKeyPair();
    const tabletId = tablet.store.device!.deviceId;
    fake.dmPreviewKeys.set(tabletId, { key: base64Url(forged.publicKey), sig: signDmPreviewKey(generateDmPreviewKeyPair().privateKey, tabletId, forged.publicKey) });

    const line = { t: "kari", b: "hei" };
    const { seq } = await kari.driver.send(dm, "mia", encodeMlsDmContent({ type: "message", id: "m-1", text: "hei" }), { preview: line });
    const sent = fake.previews.get(seq) ?? [];
    assert.deepEqual(sent.map((p) => p.deviceId), [deviceId], "only the phone whose key its own leaf signed");
    assert.deepEqual(openDmPreview(phoneKey.privateKey, deviceId, sent[0].blob), line);

    const { seq: plain } = await kari.driver.send(dm, "mia", encodeMlsDmContent({ type: "message", id: "m-2", text: "no line" }));
    assert.equal(fake.previews.get(plain), undefined, "nothing when the app gives no line");
  });

  it("keeps syncing while a server hands Welcomes out a few at a time", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    fake.syncWelcomeLimit = 1;
    const withKari = fake.dm("kari", "mia");
    const withMallory = fake.dm("mallory", "mia");
    const kari = device(fake, "kari", "laptop");
    const mallory = device(fake, "mallory", "laptop");
    const mia = device(fake, "mia", "phone");
    for (const d of [kari, mallory, mia]) await d.driver.start();
    mia.socket.online = false;
    await kari.driver.send(withKari, "mia", text("from kari"));
    await mallory.driver.send(withMallory, "mia", text("from mallory"));
    assert.equal(fake.welcomes.length, 2);

    mia.socket.online = true;
    await mia.driver.start();
    assert.deepEqual(mia.texts().sort(), ["kari: from kari", "mallory: from mallory"]);
    assert.equal(fake.welcomes.length, 0);
  });

  it("says when a device is waiting to be added", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    await assert.rejects(kari.driver.send(dm, "mia", text("x")), (e: unknown) => e instanceof MlsDriverError && e.code === "no_device");
  });
});

describe("MLS DM driver, sending across a lost connection (GRYT-1584)", () => {
  const isCode = (code: string) => (e: unknown) => e instanceof MlsDriverError && e.code === code;
  const turn = () => new Promise((resolve) => setTimeout(resolve, 5));
  const logOf = (fake: FakeDeliveryService, dm: string) => fake.groups.get(dm)!.log.filter((e) => e.kind === "application");

  async function pair() {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await kari.driver.send(dm, "mia", text("before"));
    await fake.settle();
    return { fake, dm, kari, mia };
  }

  it("waits while offline, then sends once start() has caught up", async () => {
    const { fake, dm, kari, mia } = await pair();
    kari.socket.reachable = false;
    let settled = false;
    const sending = kari.driver.send(dm, "mia", text("while down")).finally(() => (settled = true));
    await turn();
    assert.deepEqual(kari.waiting, [true]);
    assert.equal(settled, false, "it waits rather than failing");

    kari.socket.reachable = true;
    await kari.driver.start();
    const { seq } = await sending;
    await fake.settle();
    assert.deepEqual(kari.waiting, [true, false]);
    assert.deepEqual(mia.texts(), ["kari: before", "kari: while down"]);
    assert.equal(logOf(fake, dm).at(-1)!.seq, seq);
  });

  it("encrypts after the catch-up, so a device added while it waited can read it", async () => {
    const { fake, dm, kari, mia } = await pair();
    kari.socket.reachable = false;
    const sending = kari.driver.send(dm, "mia", text("while away"));
    await turn();

    // Mia's new tablet goes in while Kari is away, so the group moves on an epoch.
    const tablet = device(fake, "mia", "tablet");
    await tablet.driver.start();
    await mia.driver.send(dm, "kari", text("hi from mia"));
    await fake.settle();
    assert.equal(fake.groups.get(dm)!.epoch, 2);

    kari.socket.reachable = true;
    await kari.driver.start();
    await sending;
    await fake.settle();
    assert.equal(logOf(fake, dm).at(-1)!.epoch, 2, "encrypted in the epoch it went out in");
    assert.deepEqual(tablet.texts(), ["mia: hi from mia", "kari: while away"]);
    assert.deepEqual(tablet.undecryptable, []);
  });

  it("sends the same bytes again when an answer was lost, and the log holds it once", async () => {
    const { fake, dm, kari, mia } = await pair();
    kari.socket.lose.set("send", "answer");
    const { seq } = await kari.driver.send(dm, "mia", text("answer lost"));
    await fake.settle();
    assert.equal(logOf(fake, dm).filter((e) => e.seq === seq).length, 1);
    assert.equal(logOf(fake, dm).length, 2);
    assert.deepEqual(mia.texts(), ["kari: before", "kari: answer lost"]);
    assert.deepEqual(mia.undecryptable, []);
    assert.deepEqual(kari.waiting, [], "a lost answer isn't a lost connection");
  });

  it("goes again after a request that never arrived, and lands once", async () => {
    const { fake, dm, kari, mia } = await pair();
    kari.socket.lose.set("send", "request");
    await kari.driver.send(dm, "mia", text("request lost"));
    await fake.settle();
    assert.equal(logOf(fake, dm).length, 2);
    assert.deepEqual(mia.texts(), ["kari: before", "kari: request lost"]);
  });

  it("knows its own message in the log after a reconnect, and doesn't send it again", async () => {
    const { fake, dm, kari, mia } = await pair();
    const sendsBy = () => (fake.callsBy.get(kari.store.device!.deviceId) ?? []).filter((c) => c === "send").length;
    kari.socket.lose.set("send", "answer");
    const sending = kari.driver.send(dm, "mia", text("landed"));
    await turn();
    // Reconnected before the resend: the catch-up finds it, and the log is the answer.
    await kari.driver.start();
    const { seq } = await sending;
    assert.equal(sendsBy(), 2, "the one before, and this one once");
    assert.equal(logOf(fake, dm).filter((e) => e.seq === seq).length, 1);
    await fake.settle();
    assert.deepEqual(mia.texts(), ["kari: before", "kari: landed"]);
  });

  it("keeps its place when a commit's answer was lost, and adds the peer once", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    kari.socket.lose.set("commit", "answer");
    await kari.driver.send(dm, "mia", text("first"));
    await fake.settle();
    assert.deepEqual(kari.lost, []);
    assert.equal(fake.groups.get(dm)!.epoch, 1, "the add went in once");
    assert.deepEqual(mia.texts(), ["kari: first"]);
    await mia.driver.send(dm, "kari", text("and back"));
    await fake.settle();
    assert.deepEqual(kari.texts(), ["mia: and back"]);
  });

  it("sends in the order they were typed once it's back", async () => {
    const { fake, dm, kari, mia } = await pair();
    kari.socket.reachable = false;
    const sends = ["one", "two", "three"].map((t) => kari.driver.send(dm, "mia", text(t)));
    await turn();
    kari.socket.reachable = true;
    await kari.driver.start();
    await Promise.all(sends);
    await fake.settle();
    assert.deepEqual(mia.texts(), ["kari: before", "kari: one", "kari: two", "kari: three"]);
  });

  it("gives up after the cap, and says offline", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop", { sendGiveUpMs: 30 });
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    kari.socket.reachable = false;
    await assert.rejects(kari.driver.send(dm, "mia", text("never")), isCode("offline"));
    kari.socket.reachable = true;
    await kari.driver.start();
    await fake.settle();
    assert.deepEqual(mia.texts(), []);
  });

  it("fails what's waiting on stop(), and takes nothing after", async () => {
    const { dm, kari } = await pair();
    kari.socket.reachable = false;
    const sending = kari.driver.send(dm, "mia", text("stopped"));
    await turn();
    kari.driver.stop();
    await assert.rejects(sending, isCode("stopped"));
    await assert.rejects(kari.driver.send(dm, "mia", text("after")), isCode("stopped"));
  });

  it("still fails straight away on a refusal", async () => {
    const { fake, dm, kari } = await pair();
    fake.groups.get(dm)!.epoch = 0;
    await assert.rejects(kari.driver.send(dm, "mia", text("future")), isCode("refused"));
  });
});

describe("MLS DM driver, a device nobody added (GRYT-1858)", () => {
  const isCode = (code: string) => (e: unknown) => e instanceof MlsDriverError && e.code === code;

  /* Kari's phone and Mia have a group; Kari's laptop registers after, and nobody has sent since. */
  async function lateLaptop() {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    await phone.driver.start();
    await mia.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    const laptop = device(fake, "kari", "laptop");
    await laptop.driver.start();
    await fake.settle();
    return { fake, dm, phone, mia, laptop };
  }

  it("asks to be added on its first send, and the send goes through", async () => {
    const { fake, dm, mia, laptop } = await lateLaptop();
    await laptop.driver.send(dm, "mia", text("from the laptop"));
    await fake.settle();
    assert.ok(mia.texts().includes("kari: from the laptop"));
  });

  it("says it isn't in the group when a message comes for it, and joins once asked again", async () => {
    const { fake, dm, mia, laptop } = await lateLaptop();
    // No GroupInfo, so the laptop can't join by itself and has to ask.
    fake.groups.get(dm)!.info = undefined;
    const laptopId = laptop.store.device!.deviceId;
    for (const k of fake.keyPackages) if (k.deviceId === laptopId) k.claimed = true;

    await mia.driver.send(dm, "kari", text("one"));
    await fake.settle();
    await new Promise((resolve) => setTimeout(resolve, 3_100));
    assert.equal(laptop.store.groups.size, 0, "Mia had no package to add it with");
    assert.deepEqual(laptop.lost.at(-1), { conversationId: dm, reason: "not_added" });

    await laptop.driver.start();
    await laptop.driver.requestAdd(dm);
    await fake.settle();
    await mia.driver.send(dm, "kari", text("two"));
    await fake.settle();
    assert.deepEqual(laptop.texts(), ["mia: two"]);
  });

  it("says the peer's key isn't checked when it holds a Welcome it can't join", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const kari = device(fake, "kari", "laptop", { unpinned: ["mia"] });
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await mia.driver.send(dm, "kari", text("hei"));
    await fake.settle();
    await assert.rejects(kari.driver.send(dm, "mia", text("x")), isCode("peer_unverified"));
  });
});

describe("MLS DM driver, more than five devices (GRYT-1872)", () => {
  it("adds every one of somebody's six devices to a DM", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const mia = device(fake, "mia", "phone");
    const karis = Array.from({ length: 6 }, (_, i) => device(fake, "kari", `device ${i + 1}`));
    for (const d of [mia, ...karis]) await d.driver.start();

    await mia.driver.send(dm, "kari", text("hei alle"));
    await fake.settle();
    for (const d of karis) assert.deepEqual(d.texts(), ["mia: hei alle"]);
  });
});

describe("MLS DM driver, joining by itself (GRYT-1859)", () => {
  it("lets a new device in from the GroupInfo while every other device is closed", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    await phone.driver.start();
    await mia.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();

    phone.socket.online = false;
    mia.socket.online = false;
    const laptop = device(fake, "kari", "laptop");
    await laptop.driver.start();
    await laptop.driver.send(dm, "mia", text("fra laptopen"));
    assert.equal(fake.welcomes.length, 0, "nobody had to add it");

    mia.socket.online = true;
    phone.socket.online = true;
    await mia.driver.start();
    await phone.driver.start();
    await fake.settle();
    assert.ok(mia.texts().includes("kari: fra laptopen"));
    assert.ok(phone.texts().includes("kari: fra laptopen"));

    await mia.driver.send(dm, "kari", text("hei laptop"));
    await fake.settle();
    assert.deepEqual(laptop.texts(), ["mia: hei laptop"]);
  });

  it("takes back its own leaf when it lost the group but kept its device (GRYT-1862)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    await phone.driver.start();
    await mia.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();

    phone.socket.online = false;
    const kept = new MemoryMlsStore();
    kept.device = phone.store.device;
    const again = device(fake, "kari", "phone", { store: kept });
    await again.driver.start();
    await again.driver.send(dm, "mia", text("tilbake"));
    await fake.settle();
    assert.ok(mia.texts().includes("kari: tilbake"));

    const rec = mia.store.groups.get(dm)!;
    const state = decodeMlsGroupState(rec.state, { scope: SCOPE, trustPersonKey: async () => true });
    assert.equal(mlsGroupMembers(state, SCOPE).length, 2, "its old leaf went instead of staying beside the new one");
  });

  it("drops a copy that can't follow the log and joins again, so it can still send (GRYT-1862)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await laptop.driver.start();
    await mia.driver.start();
    await laptop.driver.send(dm, "mia", text("hei"));
    await fake.settle();

    laptop.socket.online = false;
    for (const name of ["phone", "tablet"]) {
      const d = device(fake, "kari", name);
      await d.driver.start();
      await d.driver.send(dm, "mia", text(`fra ${name}`));
      await fake.settle();
    }
    // The laptop's copy skips the phone's join, so the tablet's commit is one epoch ahead of it.
    const rec = laptop.store.groups.get(dm)!;
    rec.cursor = fake.groups.get(dm)!.log.find((e) => e.seq > rec.cursor && e.kind === "commit")!.seq;

    laptop.socket.online = true;
    await laptop.driver.start();
    await laptop.driver.send(dm, "mia", text("tilbake"));
    await fake.settle();
    assert.ok(laptop.lost.some((l) => l.reason === "out_of_sync"));
    assert.notEqual(laptop.store.device!.epochFloors?.[rec.groupId], undefined, "the dropped copy recorded no epoch floor");
    assert.ok(mia.texts().includes("kari: tilbake"));
  });

  it("won't rejoin a dropped group from a replayed Welcome or GroupInfo at or below the epoch it reached", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await laptop.driver.start();
    await mia.driver.start();
    // Only the last-resort package is left, so the Welcome stays openable after it's used.
    for (const k of fake.keyPackages) if (k.serverUserId === "mia" && !k.lastResort) k.claimed = true;
    mia.socket.online = false;
    await laptop.driver.send(dm, "mia", text("hei"));
    const [welcome] = fake.welcomes.filter((w) => w.serverUserId === "mia");
    const oldInfo = fake.groups.get(dm)!.info;
    mia.socket.online = true;
    await mia.driver.start();
    await fake.settle();
    assert.deepEqual(mia.texts(), ["kari: hei"]);
    const groupId = mia.store.groups.get(dm)!.groupId;

    mia.socket.online = false;
    const infos = [];
    for (const name of ["phone", "tablet"]) {
      const d = device(fake, "kari", name);
      await d.driver.start();
      await d.driver.send(dm, "mia", text(`fra ${name}`));
      await fake.settle();
      d.socket.online = false;
      infos.push(fake.groups.get(dm)!.info);
    }
    laptop.socket.online = false;
    mia.socket.online = true;
    const rec = mia.store.groups.get(dm)!;
    rec.cursor = fake.groups.get(dm)!.log.find((e) => e.seq > rec.cursor && e.kind === "commit")!.seq;
    fake.groups.get(dm)!.info = undefined;
    await mia.driver.requestAdd(dm);
    assert.equal(mia.store.groups.has(dm), false, "the copy that couldn't follow was dropped");
    const floor = mia.store.device!.epochFloors?.[groupId];
    assert.equal(floor, oldInfo!.epoch, "the floor is the epoch the dropped copy reached");

    await mia.driver.handleWelcome(welcome);
    assert.equal(mia.store.groups.has(dm), false, "rejoined from a replayed Welcome");
    // A server that rolled back: the old GroupInfo, and the epoch it was at.
    const group = fake.groups.get(dm)!;
    Object.assign(group, { info: oldInfo, epoch: oldInfo!.epoch });
    await mia.driver.send(dm, "kari", text("igjen")).catch(() => undefined);
    assert.equal(mia.store.groups.has(dm), false, "rejoined from a replayed GroupInfo");

    // One epoch past the floor is a way back in.
    const next = infos[0]!;
    assert.equal(next.epoch, floor! + 1);
    Object.assign(group, { info: next, epoch: next.epoch });
    await mia.driver.send(dm, "kari", text("tilbake")).catch(() => undefined);
    assert.equal(mia.store.groups.get(dm)?.groupId, groupId, "a GroupInfo one epoch past the floor didn't let it back in");
  });

  it("won't join from a Welcome for a group it already holds under another conversation", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const other = "dm:kari:mia:again";
    fake.conversations.set(other, ["kari", "mia"]);
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    // Only the last-resort package is left, so the Welcome stays openable after it's used.
    for (const k of fake.keyPackages) if (k.serverUserId === "mia" && !k.lastResort) k.claimed = true;
    mia.socket.online = false;
    await kari.driver.send(dm, "mia", text("hei"));
    const [welcome] = fake.welcomes.filter((w) => w.serverUserId === "mia");
    mia.socket.online = true;
    await mia.driver.start();
    await fake.settle();
    const held = mia.store.groups.get(dm)!;

    await mia.driver.handleWelcome({ ...welcome, conversationId: other });
    assert.equal(mia.store.groups.has(other), false);
    assert.equal(mia.store.groups.get(dm), held);
  });

  it("keeps a group that has read the log when the server says it has no such group", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await laptop.driver.start();
    await mia.driver.start();
    await laptop.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    const held = laptop.store.groups.get(dm)!;
    assert.ok(held.cursor > 0);

    const calls: string[] = [];
    const refuse = (error: string) => async () => (calls.push(error), { ok: false, error, message: error }) as never;
    mia.socket.online = false;
    await device(fake, "kari", "phone").driver.start();
    Object.assign(laptop.transport, { commit: refuse("no_group"), createGroup: refuse("group_exists") });
    await laptop.driver.send(dm, "mia", text("med telefonen")).catch(() => undefined);
    assert.deepEqual(calls, ["no_group", "group_exists"], "the commit to add the phone never went");
    assert.equal(laptop.store.groups.get(dm)?.groupId, held.groupId);
  });

  it("won't join from a GroupInfo for a group it already holds under another conversation", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const other = "dm:kari:mia:again";
    fake.conversations.set(other, ["kari", "mia"]);
    const kari = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await kari.driver.start();
    await mia.driver.start();
    await kari.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    kari.socket.online = false;
    const held = mia.store.groups.get(dm)!;
    // The server answers for the other conversation with this DM's group and GroupInfo.
    fake.groups.set(other, fake.groups.get(dm)!);

    await mia.driver.send(other, "kari", text("hallo")).catch(() => undefined);
    assert.notEqual(mia.store.groups.get(other)?.groupId, held.groupId);
    assert.equal(mia.store.groups.get(dm), held);
  });

  it("rejoins on request when its copy can't follow the log, without having to send", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const laptop = device(fake, "kari", "laptop");
    const mia = device(fake, "mia", "phone");
    await laptop.driver.start();
    await mia.driver.start();
    await laptop.driver.send(dm, "mia", text("hei"));
    await fake.settle();

    laptop.socket.online = false;
    for (const name of ["phone", "tablet"]) {
      const d = device(fake, "kari", name);
      await d.driver.start();
      await d.driver.send(dm, "mia", text(`fra ${name}`));
      await fake.settle();
    }
    const rec = laptop.store.groups.get(dm)!;
    rec.cursor = fake.groups.get(dm)!.log.find((e) => e.seq > rec.cursor && e.kind === "commit")!.seq;

    laptop.socket.online = true;
    await laptop.driver.start();
    await fake.settle();
    assert.ok(laptop.lost.some((l) => l.reason === "out_of_sync"));

    await laptop.driver.requestAdd(dm);
    await fake.settle();
    await mia.driver.send(dm, "kari", text("ser du dette?"));
    await fake.settle();
    assert.ok(laptop.texts().includes("mia: ser du dette?"));
  });

  it("lets a device back in after the server expired it, once it registers again (GRYT-1872)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const tablet = device(fake, "kari", "tablet");
    const mia = device(fake, "mia", "phone");
    for (const d of [phone, tablet, mia]) await d.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    assert.ok(tablet.texts().includes("kari: hei"));

    tablet.socket.online = false;
    fake.expire("kari", tablet.store.device!.deviceId);
    await mia.driver.send(dm, "kari", text("tablet is out"));
    await fake.settle();

    tablet.socket.online = true;
    await tablet.driver.start();
    await fake.settle();
    assert.ok(tablet.lost.some((l) => l.reason === "removed"));
    await mia.driver.send(dm, "kari", text("welcome back"));
    await fake.settle();
    assert.ok(tablet.texts().includes("mia: welcome back"));
  });

  it("describes a DM for support without creating anything (GRYT-1864)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    await phone.driver.start();
    await mia.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    const fresh = device(fake, "kari", "tablet");

    const d = await phone.driver.diagnose(dm);
    assert.equal(d.deviceId, phone.store.device!.deviceId);
    assert.equal(d.group?.epoch, 1);
    assert.deepEqual(new Set(d.inGroup?.map((m) => m.name)), new Set(["phone"]));
    assert.equal(d.inGroup?.find((m) => m.thisDevice)?.name, "phone");
    assert.equal(d.listed?.length, 2);

    const none = await fresh.driver.diagnose(dm);
    assert.equal(none.deviceId, null);
    assert.equal(fresh.store.device, null, "looking made no device record");
  });

  it("starts the DM over when nobody left in it can add anyone (GRYT-1862)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    await phone.driver.start();
    await mia.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();

    // Mia's phone goes, and Kari's takes its leaf out. Then Kari's phone goes quiet for good too.
    mia.socket.online = false;
    fake.expire("mia", mia.store.device!.deviceId);
    // Mia has no device left to add, so this fails, after the leaf is gone.
    await assert.rejects(phone.driver.send(dm, "mia", text("er du der?")), /None of their devices/);
    await fake.settle();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fake.groups.get(dm)!.info?.epoch, fake.groups.get(dm)!.epoch, "the GroupInfo after that commit is up");
    phone.socket.online = false;
    fake.expire("kari", phone.store.device!.deviceId);
    const before = fake.groups.get(dm)!.groupId;

    const tablet = device(fake, "mia", "tablet");
    const laptop = device(fake, "kari", "laptop");
    await tablet.driver.start();
    await laptop.driver.start();
    await tablet.driver.send(dm, "kari", text("ny start"));
    await fake.settle();
    assert.notEqual(fake.groups.get(dm)!.groupId, before, "a new group took the old one's place");
    assert.ok(laptop.texts().includes("mia: ny start"));
  });

  it("starts over a group with no GroupInfo once every listed device came after it (GRYT-2138)", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    await phone.driver.start();
    await mia.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    fake.groups.get(dm)!.info = undefined;
    phone.socket.online = false;
    mia.socket.online = false;
    fake.expire("kari", phone.store.device!.deviceId);
    fake.expire("mia", mia.store.device!.deviceId);
    const before = fake.groups.get(dm)!.groupId;
    await new Promise((r) => setTimeout(r, 5));

    const tablet = device(fake, "mia", "tablet");
    const laptop = device(fake, "kari", "laptop");
    await tablet.driver.start();
    await laptop.driver.start();
    await tablet.driver.send(dm, "kari", text("ny start"));
    await fake.settle();
    assert.notEqual(fake.groups.get(dm)!.groupId, before, "a new group took the old one's place");
    assert.ok(laptop.texts().includes("mia: ny start"));
  });

  it("asks to be added when there's no GroupInfo to join from", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const phone = device(fake, "kari", "phone");
    const mia = device(fake, "mia", "phone");
    await phone.driver.start();
    await mia.driver.start();
    await phone.driver.send(dm, "mia", text("hei"));
    await fake.settle();
    fake.groups.get(dm)!.info = undefined;

    const laptop = device(fake, "kari", "laptop");
    await laptop.driver.start();
    await laptop.driver.send(dm, "mia", text("via a request"));
    await fake.settle();
    assert.ok(mia.texts().includes("kari: via a request"));
  });
});

describe("MLS DM driver, a device linked to another identity", () => {
  it("keeps a stored device on restart without making one to compare", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const kept = new MemoryMlsStore();
    const first = device(fake, "kari", "phone", { store: kept });
    await first.driver.start();
    const id = kept.device!.deviceId;
    first.driver.stop();
    first.socket.online = false;

    const made: string[] = [];
    const again = device(fake, "kari", "phone", { store: kept, made });
    await again.driver.start();
    assert.equal(kept.device!.deviceId, id);
    assert.deepEqual(made, []);
  });

  it("leaves its old device behind and sends as the new one", async () => {
    const fake = new FakeDeliveryService(SCOPE);
    const dm = fake.dm("kari", "mia");
    const own = seedOf(11);
    const kept = new MemoryMlsStore();
    const before = device(fake, "kari", "windows", { seed: own, store: kept });
    const mia = device(fake, "mia", "phone");
    const pinKari = (seed: Uint8Array) => {
      const pins = mia.pins.read();
      pins[Object.keys(pins).find((k) => k.endsWith(" kari"))!].personPublicKey = base64Url(derivePersonKeyPair(seed, SCOPE).publicKey);
      mia.pins.write(pins);
    };
    pinKari(own);
    await before.driver.start();
    await mia.driver.start();
    await before.driver.send(dm, "mia", text("før"));
    await fake.settle();
    const oldDevice = kept.device!.deviceId;

    // Linking swaps the seed; Mia accepts the account's key, and the app restarts on the same store.
    before.driver.stop();
    before.socket.online = false;
    pinKari(SEEDS.kari);
    const after = device(fake, "kari", "windows", { store: kept });
    await after.driver.start();
    await after.driver.send(dm, "mia", text("etter"));
    await fake.settle();

    assert.ok(mia.texts().includes("kari: etter"));
    assert.notEqual(kept.device!.deviceId, oldDevice);
    assert.ok(!(fake.devices.get("kari") ?? []).includes(oldDevice), "the old device is gone from the server");
    await mia.driver.send(dm, "kari", text("svar"));
    await fake.settle();
    assert.ok(after.texts().includes("mia: svar"));
  });
});

