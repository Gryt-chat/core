import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sealAttachment } from "@gryt/crypto";

import {
  acceptImport,
  archivedChange,
  decodeMlsDmContent,
  dmNotificationLine,
  encodeMlsDmContent,
  historyBatches,
  importBatches,
  MAX_HISTORY_BATCH_BYTES,
  type MlsDmContent,
  readMlsDmContent,
} from "./content.ts";

const raw = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const meta = () => sealAttachment({ bytes: new Uint8Array([1, 2, 3]), conversationId: "dm:a:b", name: "a.png", mime: "image/png", width: 2, height: 1 }).meta;

describe("MLS DM content", () => {
  it("writes the same bytes the phone writes, and reads them", () => {
    // As mobile's encodeMlsContent writes them: `{ v: 1, ...content }`.
    const phone = [
      { type: "message", id: "8d0e1c1e-1111-4a4a-9b9b-222233334444", text: "hei", replyTo: "q" },
      { type: "message", id: "a", text: "" },
      { type: "edit", id: "a", text: "hallo" },
      { type: "delete", id: "a" },
    ] as const;
    for (const c of phone) {
      const bytes = raw({ v: 1, ...c });
      assert.deepEqual(encodeMlsDmContent(c), bytes);
      assert.deepEqual(decodeMlsDmContent(bytes), c);
    }
  });

  it("carries the keys to open a sealed upload", () => {
    const c: MlsDmContent = { type: "message", id: "m", text: "", attachments: { "0b7a-upload_1": meta() } };
    assert.deepEqual(decodeMlsDmContent(encodeMlsDmContent(c)), c);
    assert.ok(!new TextDecoder().decode(encodeMlsDmContent({ type: "message", id: "m", text: "x", attachments: {} })).includes("attachments"));
  });

  it("drops fields it doesn't know, at the top and inside a file's keys", () => {
    const m = meta();
    const read = decodeMlsDmContent(raw({ v: 1, type: "message", id: "m", text: "x", extra: 1, attachments: { u: { ...m, evil: "<script>" } } }));
    assert.deepEqual(read, { type: "message", id: "m", text: "x", attachments: { u: m } });
  });

  it("refuses anything off rather than guessing", () => {
    const m = meta();
    const bad: unknown[] = [
      { v: 2, type: "message", id: "a", text: "x" },
      { v: "1", type: "message", id: "a", text: "x" },
      { v: 1, type: "poll", id: "a" },
      { v: 1, type: "message", id: "x".repeat(65), text: "x" },
      { v: 1, type: "message", id: "", text: "x" },
      { v: 1, type: "message", id: "a" },
      { v: 1, type: "message", id: "a", text: 5 },
      { v: 1, type: "message", id: "a", text: "x".repeat(32_001) },
      { v: 1, type: "message", id: "a", text: "x", replyTo: 7 },
      { v: 1, type: "edit", id: "a" },
      { v: 1, type: "message", id: "a", text: "x", attachments: [m] },
      { v: 1, type: "message", id: "a", text: "x", attachments: {} },
      { v: 1, type: "message", id: "a", text: "x", attachments: { "../etc": m } },
      { v: 1, type: "message", id: "a", text: "x", attachments: { u: { ...m, key: m.key.slice(1) } } },
      { v: 1, type: "message", id: "a", text: "x", attachments: { u: { ...m, iv: "!!" } } },
      { v: 1, type: "message", id: "a", text: "x", attachments: { u: { ...m, size: -1 } } },
      { v: 1, type: "message", id: "a", text: "x", attachments: { u: { ...m, width: 1.5 } } },
      { v: 1, type: "message", id: "a", text: "x", attachments: { u: { ...m, name: "n".repeat(256) } } },
      { v: 1, type: "message", id: "a", text: "x", attachments: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`u${i}`, m])) },
      [1, 2],
      null,
      "message",
    ];
    for (const v of bad) assert.equal(decodeMlsDmContent(raw(v)), null, JSON.stringify(v)?.slice(0, 80));
    assert.equal(decodeMlsDmContent(new TextEncoder().encode('{"v":1,"type":"message","id":"a","text":"x","attachments":{"__proto__":{}}}')), null);
    assert.equal(decodeMlsDmContent(new Uint8Array([0xff, 0xfe])), null);
  });

  it("carries a reaction as an explicit add or remove on a message id", () => {
    const reactions: MlsDmContent[] = [
      { type: "reaction", id: "8d0e1c1e-1111-4a4a-9b9b-222233334444", emoji: "👍", action: "add" },
      { type: "reaction", id: "a", emoji: "❤️", action: "remove" },
      { type: "reaction", id: "a", emoji: ":party_owl:", action: "add" },
      { type: "reaction", id: "a", emoji: "👍🏽", action: "add" },
      { type: "reaction", id: "a", emoji: "🇳🇴", action: "add" },
      { type: "reaction", id: "a", emoji: "1️⃣", action: "add" },
      { type: "reaction", id: "a", emoji: "👩🏻‍❤️‍💋‍👨🏼", action: "add" },
      { type: "reaction", id: "a", emoji: "🏴󠁧󠁢󠁳󠁣󠁴󠁿", action: "add" },
      { type: "reaction", id: "a", emoji: "©️", action: "add" },
    ];
    for (const c of reactions) {
      const bytes = encodeMlsDmContent(c);
      assert.deepEqual(bytes, raw({ v: 1, ...c }));
      assert.deepEqual(decodeMlsDmContent(bytes), c);
    }
  });

  it("reads every emoji the pickers offer as a reaction", () => {
    // Node's RGI_Emoji set is the list both pickers draw from, give or take a Unicode version.
    const rgi = /^\p{RGI_Emoji}$/v;
    const samples = ["😀", "🫠", "🧑‍🧑‍🧒‍🧒", "🏳️‍🌈", "🏳️‍⚧️", "#️⃣", "*️⃣", "👁️‍🗨️", "🧔🏿‍♂️", "🐦‍🔥", "™️", "〰️", "🅰️"];
    for (const emoji of samples) {
      assert.ok(rgi.test(emoji), emoji);
      assert.ok(decodeMlsDmContent(raw({ v: 1, type: "reaction", id: "a", emoji, action: "add" })), emoji);
    }
  });

  it("refuses a reaction that isn't one emoji", () => {
    const bad = [
      "",
      "lol",
      "1",
      "#",
      "👍 ",
      " 👍",
      "👍\n",
      "‍",
      "️",
      "🏻",
      "👍".repeat(13),
      ":a:",
      ":x" + "x".repeat(32) + ":",
      ":party owl:",
      ":<img>:",
      "<img src=x onerror=alert(1)>",
      "é",
      "中",
      "\u202e👍",
    ];
    for (const emoji of bad) {
      assert.equal(decodeMlsDmContent(raw({ v: 1, type: "reaction", id: "a", emoji, action: "add" })), null, JSON.stringify(emoji));
    }
    for (const v of [
      { v: 1, type: "reaction", id: "a", emoji: "👍" },
      { v: 1, type: "reaction", id: "a", emoji: "👍", action: "toggle" },
      { v: 1, type: "reaction", id: "a", emoji: 1, action: "add" },
      { v: 1, type: "reaction", emoji: "👍", action: "add" },
      { v: 1, type: "reaction", id: "x".repeat(65), emoji: "👍", action: "add" },
    ]) {
      assert.equal(decodeMlsDmContent(raw(v)), null, JSON.stringify(v));
    }
    assert.throws(() => encodeMlsDmContent({ type: "reaction", id: "a", emoji: "hei", action: "add" }));
  });

  it("drops fields it doesn't know on a reaction", () => {
    assert.deepEqual(decodeMlsDmContent(raw({ v: 1, type: "reaction", id: "a", emoji: "👍", action: "add", text: "x", users: ["b"] })), {
      type: "reaction",
      id: "a",
      emoji: "👍",
      action: "add",
    });
  });

  it("tells content from a newer app apart from junk", () => {
    const newer: unknown[] = [
      { v: 1, type: "poll", id: "a", question: "?" },
      { v: 1, type: "read_receipt", id: "a" },
      { v: 2, type: "message", id: "a", text: "x" },
      { v: 2, type: "something_else" },
    ];
    for (const v of newer) {
      assert.equal(readMlsDmContent(raw(v)), "newer", JSON.stringify(v));
      assert.equal(decodeMlsDmContent(raw(v)), null, JSON.stringify(v));
    }
    const junk: unknown[] = [
      { v: 1, type: "message", id: "a" },
      { v: 1, type: "reaction", id: "a", emoji: "lol", action: "add" },
      { v: 1, type: "edit", id: "a", text: 5 },
      { v: 1, type: "poll" },
      { v: 1, type: "poll", id: "" },
      { v: 1, type: "Poll", id: "a" },
      { v: 1, type: "<script>", id: "a" },
      { v: 1, type: 7, id: "a" },
      { v: 1, id: "a" },
      { v: 2 },
      { v: 1.5, type: "poll", id: "a" },
      { v: 0, type: "poll", id: "a" },
      { v: "2", type: "poll", id: "a" },
      [1, 2],
      null,
    ];
    for (const v of junk) assert.equal(readMlsDmContent(raw(v)), null, JSON.stringify(v));
    assert.equal(readMlsDmContent(new Uint8Array([0xff, 0xfe])), null);
    const c: MlsDmContent = { type: "reaction", id: "a", emoji: "👍", action: "add" };
    assert.deepEqual(readMlsDmContent(encodeMlsDmContent(c)), c);
  });

  it("won't write what it wouldn't read", () => {
    assert.throws(() => encodeMlsDmContent({ type: "message", id: "", text: "x" }));
    assert.throws(() => encodeMlsDmContent({ type: "message", id: "a", text: "x", replyTo: "r".repeat(65) }));
  });
});

describe("history from the other person (GRYT-1875)", () => {
  const entry = (n: number, text = `melding ${n}`) => ({ id: `m${n}`, senderId: n % 2 ? "kari" : "mia", sentAt: 1_000 + n, text });

  it("reads back what it writes, and refuses a bad entry", () => {
    const content = { type: "history" as const, id: "h1", entries: [entry(1), { ...entry(2), replyTo: "m1" }] };
    assert.deepEqual(decodeMlsDmContent(encodeMlsDmContent(content)), content);
    const bad = new TextEncoder().encode(JSON.stringify({ v: 1, type: "history", id: "h2", entries: [{ ...entry(3), sentAt: -1 }] }));
    assert.equal(decodeMlsDmContent(bad), null);
    const empty = new TextEncoder().encode(JSON.stringify({ v: 1, type: "history", id: "h3", entries: [] }));
    assert.equal(decodeMlsDmContent(empty), null);
  });

  it("splits into batches that each fit one send, oldest first", () => {
    let n = 0;
    const entries = Array.from({ length: 30 }, (_, i) => entry(30 - i, "x".repeat(4_000)));
    const batches = historyBatches(entries, () => `h${n++}`);
    assert.ok(batches.length > 1);
    for (const b of batches) assert.ok(encodeMlsDmContent(b).length <= MAX_HISTORY_BATCH_BYTES);
    const ids = batches.flatMap((b) => b.entries.map((e) => e.id));
    assert.equal(ids.length, 30);
    assert.equal(ids[0], "m1", "oldest first");
  });
});

describe("an import from your own Discord data (GRYT-1965)", () => {
  const t = Date.UTC(2023, 3, 12, 21, 14);
  const entry = (n: number, text = `melding ${n}`) => ({ id: `d${n}`, sentAt: t + n, text });
  const content = (entries: ReturnType<typeof entry>[]) => ({ type: "import" as const, id: "i1", source: "discord" as const, entries });

  it("reads back what it writes, with no sender in it", () => {
    const c = content([entry(1), { ...entry(2), attachments: { "0b7a-upload_1": meta() } }]);
    const bytes = encodeMlsDmContent(c);
    assert.deepEqual(decodeMlsDmContent(bytes), c);
    assert.ok(!new TextDecoder().decode(bytes).includes("senderId"));
  });

  it("drops a sender a batch claims, and refuses a bad batch", () => {
    const claimed = raw({ v: 1, type: "import", id: "i2", source: "discord", entries: [{ ...entry(1), senderId: "mia" }] });
    assert.deepEqual(decodeMlsDmContent(claimed), { ...content([entry(1)]), id: "i2" });
    for (const bad of [
      { v: 1, type: "import", id: "i3", source: "slack", entries: [entry(1)] },
      { v: 1, type: "import", id: "i4", entries: [entry(1)] },
      { v: 1, type: "import", id: "i5", source: "discord", entries: [] },
      { v: 1, type: "import", id: "i6", source: "discord", entries: [{ ...entry(1), sentAt: -1 }] },
    ]) assert.equal(readMlsDmContent(raw(bad)), null, JSON.stringify(bad));
  });

  it("files every entry under whoever sent the batch", () => {
    const got = acceptImport(content([entry(1), entry(2)]), { senderId: "kari", at: t + 60_000 });
    assert.deepEqual(got.map((e) => e.senderId), ["kari", "kari"]);
    assert.deepEqual(got[0], { id: "d1", senderId: "kari", sentAt: t + 1, text: "melding 1" });
  });

  it("drops entries dated after the server got them, or before Discord existed", () => {
    const old = { id: "d0", sentAt: Date.UTC(2014, 11, 31), text: "too old" };
    const got = acceptImport(content([old, entry(1), entry(9)]), { senderId: "kari", at: t + 5 });
    assert.deepEqual(got.map((e) => e.id), ["d1"]);
  });

  it("splits into batches that each fit one send, oldest first", () => {
    let n = 0;
    const entries = Array.from({ length: 30 }, (_, i) => entry(30 - i, "x".repeat(4_000)));
    const batches = importBatches(entries, () => `i${n++}`);
    assert.ok(batches.length > 1);
    for (const b of batches) assert.ok(encodeMlsDmContent(b).length <= MAX_HISTORY_BATCH_BYTES);
    const ids = batches.flatMap((b) => b.entries.map((e) => e.id));
    assert.equal(ids.length, 30);
    assert.equal(ids[0], "d1", "oldest first");
  });
});

describe("a DM's notification line (GRYT-2275)", () => {
  const file = (mime: string) => sealAttachment({ bytes: new Uint8Array(1), conversationId: "dm_x", name: "f", mime }).meta;

  it("is the first line with words in it, cut at a hundred characters", () => {
    assert.equal(dmNotificationLine({ type: "message", id: "1", text: "\n  hei der  \nmore" }), "hei der");
    const long = "😀".repeat(150);
    const line = dmNotificationLine({ type: "message", id: "1", text: long }) ?? "";
    assert.equal(Array.from(line).length, 100);
    assert.ok(line.endsWith("…") && !line.includes("\uFFFD"));
  });

  it("names pictures and files when there's no text, and nothing for the rest", () => {
    assert.equal(dmNotificationLine({ type: "message", id: "1", text: "", attachments: { a: file("image/png") } }), "Sent a picture");
    assert.equal(dmNotificationLine({ type: "message", id: "1", text: "", attachments: { a: file("image/png"), b: file("application/pdf") } }), "Sent 2 files");
    assert.equal(dmNotificationLine({ type: "message", id: "1", text: "  " }), null);
    assert.equal(dmNotificationLine({ type: "reaction", id: "1", emoji: "👍", action: "add" }), null);
    assert.equal(dmNotificationLine({ type: "edit", id: "1", text: "x" }), null);
  });
});

describe("archivedChange", () => {
  const self = "me";
  it("lets the sender change their own message, and nobody else", () => {
    const mine = { senderId: "kari" };
    assert.equal(archivedChange(mine, { type: "edit", senderId: "kari", self }), "keep");
    assert.equal(archivedChange(mine, { type: "message", senderId: "kari", self }), "keep");
    assert.equal(archivedChange(mine, { type: "delete", senderId: "mia", self }), "refuse");
    assert.equal(archivedChange(mine, { type: "message", senderId: "mia", self }), "refuse");
  });

  it("starts a new message, and drops an edit or delete for one it never had", () => {
    assert.equal(archivedChange(undefined, { type: "message", senderId: "kari", self }), "fresh");
    assert.equal(archivedChange(null, { type: "edit", senderId: "kari", self }), "refuse");
  });

  it("never edits or deletes a copy someone else shared, even under their own name", () => {
    const claim = { senderId: "kari", sharedBy: "kari" };
    assert.equal(archivedChange(claim, { type: "edit", senderId: "kari", self }), "refuse");
    assert.equal(archivedChange(claim, { type: "delete", senderId: "kari", self }), "refuse");
  });

  it("replaces a shared copy squatting an id with the real message", () => {
    const squat = { senderId: "kari", sharedBy: "kari" };
    assert.equal(archivedChange(squat, { type: "message", senderId: "mia", self }), "fresh");
  });

  it("treats a copy from this person's own devices like any other record", () => {
    const own = { senderId: "kari", sharedBy: self };
    assert.equal(archivedChange(own, { type: "edit", senderId: "kari", self }), "keep");
    assert.equal(archivedChange(own, { type: "edit", senderId: "mia", self }), "refuse");
  });
});
