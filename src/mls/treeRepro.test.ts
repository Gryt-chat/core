import { it } from "node:test";
import { addMlsMembers, asIdentityScope, createMlsDevice, createMlsGroup, generateMlsKeyPackage, joinMlsGroup, processMlsMessage, removeMlsMembers, type MlsGroupState } from "@gryt/crypto";

const SCOPE = asIdentityScope("srv:tree");
const seed = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (i * n + n) % 251);
const trust = { scope: SCOPE, trustPersonKey: async () => true };

// ops: "X+N" device X adds N, "X-N" device X removes N. Everyone in the group applies each commit.
async function scenario(ops: string[]) {
  const devs = new Map<number, { d: Awaited<ReturnType<typeof createMlsDevice>>; kp: Awaited<ReturnType<typeof generateMlsKeyPackage>> }>();
  const get = async (n: number) => {
    if (!devs.has(n)) {
      const d = await createMlsDevice({ seed: seed(n % 2 ? 5 : 3), scope: SCOPE, deviceName: `d${n}` });
      devs.set(n, { d, kp: await generateMlsKeyPackage(d) });
    }
    return devs.get(n)!;
  };
  const states = new Map<number, MlsGroupState>([[0, await createMlsGroup((await get(0)).d, trust)]]);
  for (const op of ops) {
    const m = /^(\d+)([+-])([\d,]+)$/.exec(op)!;
    const [x, kind] = [Number(m[1]), m[2]];
    const ns = m[3].split(",").map(Number);
    const c = kind === "+"
      ? await addMlsMembers(states.get(x)!, await Promise.all(ns.map(async (n) => (await get(n)).kp.keyPackage)))
      : await removeMlsMembers(states.get(x)!, await Promise.all(ns.map(async (n) => (await get(n)).d.deviceId)), SCOPE);
    for (const [y, s] of states) {
      if (y === x || (kind === "-" && ns.includes(y))) continue;
      states.set(y, (await processMlsMessage(s, c.commit)).state);
    }
    states.set(x, c.state);
    for (const n of ns) {
      if (kind === "-") states.delete(n);
      else {
        try {
          states.set(n, await joinMlsGroup(c.welcome!, (await get(n)).kp.keyPackage, (await get(n)).kp.privatePackage, trust));
        } catch (e) {
          return `FAILS: device ${n} at ${op} after [${ops.slice(0, ops.indexOf(op)).join(" ")}]: ${(e as Error).message}`;
        }
      }
    }
  }
  return "ok";
}

it("tree repro", async () => {
  for (const ops of [
    ["0+1", "1+2", "0+3,4", "1-3", "2+5", "0+6"],
    ["0+1", "1+2", "0+3,4", "1-3", "2+5", "2+6"],
    ["0+1", "1+2", "0+3,4", "1-3", "2+5", "1+6"],
    ["0+1", "1+2", "0+3,4", "1-3", "2+5", "5+6"],
    ["0+1", "1+2", "0+3,4", "1-3", "2+5", "4+6"],
  ]) console.log(ops.join(" "), "=>", await scenario(ops));
});
