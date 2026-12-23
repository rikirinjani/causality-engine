/**
 * WebSocket server: checkpoint chunking, explain and the timeline (branch) API.
 *
 * These messages are what the Godot addon sends (godot/addons/causality_engine/ce_client.gd).
 * They were missing from the committed server while the docs described them, so each one is
 * exercised here over a real socket.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import WebSocket from "ws";
import {
  createEngine, createWorld, submitIntervention, advance, stateHash, traceHash, makeConfig,
  type Intervention,
} from "../api/public.js";
import { startCeWsServer, type CeWsHandle } from "./ce-ws-server.js";
import { ROUTE_ID, WORLD_SEED } from "../game/content.js";

type Msg = Record<string, any>;

interface Client {
  ws: WebSocket;
  send(msg: Msg): void;
  /** Resolves with the next unread message of this type. */
  next(type: string): Promise<Msg>;
  /** Removes and returns the unread messages of this type. */
  take(type: string): Msg[];
}

let handle: CeWsHandle;
let c: Client;

function connect(): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}`);
    let queue: Msg[] = [];
    const waiters: Array<{ type: string; resolve: (m: Msg) => void }> = [];
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as Msg;
      const i = waiters.findIndex((w) => w.type === msg.type);
      if (i >= 0) waiters.splice(i, 1)[0]!.resolve(msg);
      else queue.push(msg);
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        ws,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next: (type) =>
          new Promise((r) => {
            const i = queue.findIndex((m) => m.type === type);
            if (i >= 0) r(queue.splice(i, 1)[0]!);
            else waiters.push({ type, resolve: r });
          }),
        take: (type) => {
          const found = queue.filter((m) => m.type === type);
          queue = queue.filter((m) => m.type !== type);
          return found;
        },
      }),
    );
  });
}

function iv(id: string, action: string, target: Intervention["target"]): Intervention {
  return {
    id, tick: 0, actor: "player", action, target, location: "RF",
    magnitude: 1, causalDomains: [], provenance: { submittedAtTick: 0, sequence: 0 },
  };
}
const destroyBridge = iv("bridge", "destroy_infrastructure", { type: "infrastructure", id: ROUTE_ID });
const subsidy = iv("subsidy", "grant_merchant_subsidy", { type: "region", id: "RF" });

async function submit(intervention: Intervention): Promise<void> {
  c.send({ type: "submit", intervention });
  expect((await c.next("result")).ok).toBe(true);
}
async function step(ticks: number): Promise<Msg> {
  c.send({ type: "advance", ticks });
  return c.next("advanced");
}
async function save(): Promise<{ cid: string; checkpoint: string; delivery: string; parts: Msg[] }> {
  c.send({ type: "checkpoint" });
  const done = await c.next("checkpointed");
  const parts = c.take("checkpoint-part").filter((p) => p.cid === done.cid);
  expect(parts.length).toBe(done.parts);
  return { cid: done.cid, checkpoint: parts.map((p) => p.part).join(""), delivery: done.delivery, parts };
}
async function bridgeHealth(): Promise<number> {
  c.send({ type: "snapshot" });
  return (await c.next("snapshot")).regions.RF.infrastructure[ROUTE_ID].health;
}
/** The same scenario through the engine directly, with no server. */
function direct(interventions: Intervention[], ticks: number) {
  const engine = createEngine();
  const world = createWorld(makeConfig({ seed: WORLD_SEED }), engine);
  for (const i of interventions) submitIntervention(world, i, engine);
  advance(world, engine, ticks);
  return world;
}

beforeEach(async () => {
  handle = await startCeWsServer({ port: 0, seed: WORLD_SEED });
  c = await connect();
});
afterEach(async () => {
  c.ws.terminate();
  await handle.stop();
});

describe("ws server: checkpoint", () => {
  it("sends ordered parts that stay under Godot's 64 KiB frame limit and restore exactly", async () => {
    await submit(destroyBridge);
    const at15 = await step(15);
    const cp = await save();
    expect(cp.checkpoint.length).toBeGreaterThan(24 * 1024);
    expect(cp.parts.map((p) => p.index)).toEqual(cp.parts.map((_, i) => i));
    for (const p of cp.parts) {
      expect(p.total).toBe(cp.parts.length);
      expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(64 * 1024);
    }

    expect((await step(3)).stateHash).not.toBe(at15.stateHash);
    c.send({ type: "restore", checkpoint: cp.checkpoint, delivery: cp.delivery });
    const restored = await c.next("restored");
    expect(restored.tick).toBe(15);
    expect(restored.stateHash).toBe(at15.stateHash);
  });
});

describe("ws server: explain", () => {
  it("roots the grain price in the player's intervention", async () => {
    await submit(destroyBridge);
    await step(5);
    c.send({ type: "explain", quantity: "RF:price:grain" });
    const reply = await c.next("explanation");
    expect(reply.quantity).toBe("RF:price:grain");
    expect(reply.explanation.explained).toBe(true);
    expect(reply.explanation.roots.map((r: Msg) => r.action)).toContain("destroy_infrastructure");
  });

  it("rejects a missing quantity", async () => {
    c.send({ type: "explain" });
    expect(await c.next("result")).toMatchObject({ ok: false, errors: ["missing quantity"] });
  });
});

describe("ws server: timelines", () => {
  it("rewind returns to the checkpoint on a new timeline", async () => {
    const cp = await save();
    const before = handle.getCurrentTimelineId();
    await submit(destroyBridge);
    await step(5);
    expect(await bridgeHealth()).toBe(0);

    c.send({ type: "rewind", checkpointId: cp.cid });
    const rewound = await c.next("rewound");
    expect(rewound).toMatchObject({ ok: true, tick: 0, abandonedTimelineId: before });
    expect(rewound.timelineId).not.toBe(before);
    expect(await bridgeHealth()).toBeGreaterThan(0);
  });

  it("fork isolates the branch, and both sides match the engine run directly", async () => {
    const cp = await save();
    const a = handle.getCurrentTimelineId();
    await submit(destroyBridge);
    const endA = await step(5);

    c.send({ type: "fork", checkpointId: cp.cid, discriminator: "B" });
    const forked = await c.next("forked");
    const b = forked.timelineId;
    expect(forked).toMatchObject({ ok: true, parentTimelineId: a, tick: 0 });
    expect(b).not.toBe(a);
    await submit(subsidy);
    const endB = await step(5);

    c.send({ type: "list-timelines" });
    const { timelines } = await c.next("timelines");
    expect(timelines.map((t: Msg) => [t.timelineId, t.origin, t.current])).toEqual([
      [a, "genesis", false],
      [b, "fork", true],
    ]);

    c.send({ type: "compare-timelines", a, b });
    expect(await c.next("comparison")).toMatchObject({
      a: { timelineId: a, stateHash: endA.stateHash, bridgeIntact: false },
      b: { timelineId: b, stateHash: endB.stateHash, bridgeIntact: true },
      stateHashEqual: false,
      traceHashEqual: false,
    });

    c.send({ type: "timeline-info", timelineId: b });
    expect(await c.next("timeline-info")).toMatchObject({ timelineId: b, tick: 5, traceHash: endB.traceHash });

    // Going back to A finds it exactly as it was left.
    c.send({ type: "switch-timeline", timelineId: a });
    expect(await c.next("switched")).toMatchObject({ ok: true, timelineId: a, tick: 5, stateHash: endA.stateHash });

    const ref = direct([destroyBridge], 5);
    expect(endA.stateHash).toBe(stateHash(ref));
    expect(endA.traceHash).toBe(traceHash(ref));
  });

  it("rejects unknown checkpoints and timelines without changing the current one", async () => {
    const before = handle.getCurrentTimelineId();
    for (const msg of [
      { type: "fork", checkpointId: "nope" },
      { type: "rewind", checkpointId: "nope" },
      { type: "switch-timeline", timelineId: "nope" },
      { type: "timeline-info", timelineId: "nope" },
      { type: "compare-timelines", a: before, b: "nope" },
    ]) {
      c.send(msg);
      expect((await c.next("result")).ok, msg.type).toBe(false);
    }
    expect(handle.getCurrentTimelineId()).toBe(before);
  });

  it("marks a consumer disconnected on the timeline it moved to", async () => {
    const { consumerId } = await c.next("welcome");
    const cp = await save();
    c.send({ type: "fork", checkpointId: cp.cid, discriminator: "B" });
    await c.next("forked");
    expect(handle.getDelivery().channels[consumerId]!.connected).toBe(true);
    c.ws.close();
    await vi.waitFor(() => expect(handle.getDelivery().channels[consumerId]!.connected).toBe(false));
  });
});
