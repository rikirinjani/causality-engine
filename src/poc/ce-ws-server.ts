/**
 * P-017: CE WebSocket Push Server — transport-neutral delivery boundary
 *
 * WebSocket is a PUSH TRANSPORT over the SAME delivery contract as HTTP polling:
 *   poll/ack/stateSync/resync semantics are preserved; the server pushes what a
 *   polling adapter would have pulled. CE tick timing stays CLIENT-DRIVEN (the
 *   game sends `advance`); the server never ticks on its own. WS therefore adds
 *   no fourth causal clock: T_ce owns causality, T_adp owns visibility, T_render
 *   owns rendering — unchanged.
 *
 * Protocol (JSON text frames):
 *   Client → Server:
 *     {"type":"create-world","seed":42}
 *     {"type":"submit","intervention":{...}}
 *     {"type":"submit-batch","interventions":[{...}]}
 *     {"type":"advance","ticks":5}
 *     {"type":"ack","streamSeq":42}
 *     {"type":"state-sync"}
 *     {"type":"checkpoint"}
 *     {"type":"restore","checkpoint":"...","delivery":"..."}
 *     {"type":"explain","quantity":"RF:price:grain"}
 *     {"type":"fork","checkpointId":"...","discriminator":"B"}
 *     {"type":"rewind","checkpointId":"..."}
 *     {"type":"switch-timeline","timelineId":"..."}
 *     {"type":"list-timelines"}
 *     {"type":"timeline-info","timelineId":"..."}
 *     {"type":"compare-timelines","a":"...","b":"..."}
 *     {"type":"ping"}
 *   Server → Client (push):
 *     {"type":"welcome","consumerId","tick","streamSeq","stateHash"}
 *     {"type":"events","events":[{eventId,attempt,streamSeq,event}]}   (delivery order)
 *     {"type":"gap","gap":{...RetentionGap}}                           (explicit, never silent)
 *     {"type":"sync","sync":{...StateSync}}
 *     {"type":"result","ok","errors","interventionSeq"}                (submit reply)
 *     {"type":"advanced","tick","stateHash","traceHash"}
 *     {"type":"checkpoint-part","cid","index","total","part"}          (24 KiB pieces, in order)
 *     {"type":"checkpointed","cid","delivery","parts"}                 (after the last part)
 *     {"type":"explanation","quantity","explanation"}
 *     {"type":"forked"|"rewound"|"switched","ok","timelineId","tick","stateHash"}
 *     {"type":"timelines","timelines":[{timelineId,origin,tick,stateHash,current,...}]}
 *     {"type":"timeline-info","timelineId","lineage","tick","stateHash","traceHash"}
 *     {"type":"comparison","a","b","physicsEqual","stateHashEqual","traceHashEqual"}
 *     {"type":"restored","tick","stateHash"}
 *     {"type":"pong"}
 *
 * Backpressure: before pushing events the server checks `ws.bufferedAmount`.
 * If the socket is saturated, the server SKIPS the push for that round — the
 * consumer's cursor is NOT advanced, facts remain in CE's bounded retention,
 * and the consumer learns it fell behind via an explicit gap. CE's tick/advance
 * never blocks on the socket.
 *
 * Run standalone: npx tsx src/poc/ce-ws-server.ts   (port 7778)
 */
import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import {
  createEngine, createWorld, submitIntervention, submitBatch, advance, snapshot,
  stateHash, traceHash,
  createCheckpoint, serializeCheckpoint, deserializeCheckpoint,
  validateCheckpoint, restoreCheckpoint,
  makeConfig, attachEngine,
  poll, ack, stateSync, resync,
  createDeliveryState, registerConsumer,
  serializeDelivery, deserializeDelivery,
  explain, forkTimeline, rewindTo,
  type Engine, type WorldState, type Intervention, type DeliveryState,
  type PollResult,
} from "../api/public.js";

// ── Types ──────────────────────────────────────────────────────────────────

export interface CeWsOptions {
  port?: number;
  seed?: number;
  /** Max bytes of unsent data before the server stops pushing (backpressure). */
  bufferedAmountLimit?: number;
}

export interface CeWsHandle {
  server: WebSocketServer;
  port: number;
  stop(): Promise<void>;
  getWorld(): WorldState;
  getDelivery(): DeliveryState;
  getEngine(): Engine;
  /** All timeline ids currently registered on the server. */
  getTimelines(): string[];
  /** The timeline the server currently simulates. */
  getCurrentTimelineId(): string;
}

// ── Runtime (shared world + delivery) ──────────────────────────────────────

interface TimelineEntry {
  world: WorldState;
  engine: Engine;
  delivery: DeliveryState;
}

interface Runtime {
  /** All timelines in this world, keyed by timelineId. The genesis timeline is created at startup. */
  timelines: Map<string, TimelineEntry>;
  /** The timeline the server currently simulates (all submit/advance/snapshot act on it). */
  currentTimelineId: string;
  /** Checkpoints created via the checkpoint message, keyed by checkpointId (for fork/rewind). */
  checkpoints: Map<string, ReturnType<typeof createCheckpoint>>;
  consumerCount: number;
}

function createRuntime(seed: number): Runtime {
  const engine = createEngine();
  const world = createWorld(makeConfig({ seed }), engine);
  const delivery = createDeliveryState();
  const timelineId = world.lineage.timelineId;
  const timelines = new Map<string, TimelineEntry>();
  timelines.set(timelineId, { world, engine, delivery });
  return { timelines, currentTimelineId: timelineId, checkpoints: new Map(), consumerCount: 0 };
}

/** The currently active timeline entry. */
function current(rt: Runtime): TimelineEntry {
  return rt.timelines.get(rt.currentTimelineId)!;
}

// ── Message handling ───────────────────────────────────────────────────────

function send(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function pushForConsumer(rt: Runtime, socket: WebSocket, consumerId: string, limit: number): void {
  // Backpressure: if the socket is saturated, skip pushing this round. The cursor is
  // NOT advanced; facts remain in CE retention; a later push or gap resolves it.
  if (socket.bufferedAmount > limit) {
    return;
  }
  const entry = current(rt);
  const result: PollResult = poll(entry.world, entry.delivery, consumerId);
  if (result.status === "deliverable") {
    send(socket, {
      type: "events",
      events: result.attempts.map((a) => ({
        eventId: a.eventId,
        attempt: a.attempt,
        streamSeq: a.streamSeq,
        event: a.event,
      })),
    });
  } else if (result.status === "gap") {
    send(socket, { type: "gap", gap: result.gap });
  }
  // caught_up / disconnected / wrong_timeline: nothing to push (no spurious frames).
}

function handleMessage(rt: Runtime, socket: WebSocket, consumerId: string, raw: string, limit: number): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    send(socket, { type: "result", ok: false, errors: ["malformed JSON"] });
    return;
  }
  const type = msg["type"];

  switch (type) {
    case "create-world": {
      const seed = typeof msg["seed"] === "number" ? msg["seed"] : 42;
      const fresh = createRuntime(seed);
      rt.timelines = fresh.timelines;
      rt.currentTimelineId = fresh.currentTimelineId;
      rt.checkpoints = fresh.checkpoints;
      const entry = current(rt);
      registerConsumer(entry.delivery, consumerId);
      send(socket, { type: "result", ok: true, tick: entry.world.tick, stateHash: stateHash(entry.world) });
      break;
    }
    case "submit": {
      const intervention = msg["intervention"] as Intervention;
      if (!intervention) {
        send(socket, { type: "result", ok: false, errors: ["missing intervention"] });
        break;
      }
      const entry = current(rt);
      const result = submitIntervention(entry.world, intervention, entry.engine);
      send(socket, {
        type: "result",
        ok: result.ok,
        errors: result.errors,
        interventionSeq: entry.world.interventionSeq,
      });
      break;
    }
    case "submit-batch": {
      const interventions = (msg["interventions"] as Intervention[]) ?? [];
      const entry = current(rt);
      const results = submitBatch(entry.world, interventions, entry.engine);
      send(socket, { type: "result", ok: true, results });
      break;
    }
    case "advance": {
      const ticks = typeof msg["ticks"] === "number" ? msg["ticks"] : 1;
      const entry = current(rt);
      advance(entry.world, entry.engine, ticks);
      send(socket, {
        type: "advanced",
        tick: entry.world.tick,
        stateHash: stateHash(entry.world),
        traceHash: traceHash(entry.world),
      });
      // Push any facts this advance produced (delivery order), or an explicit gap.
      pushForConsumer(rt, socket, consumerId, limit);
      break;
    }
    case "ack": {
      const streamSeq = msg["streamSeq"] as number;
      const entry = current(rt);
      const result = ack(entry.world, entry.delivery, consumerId, streamSeq);
      send(socket, { type: "result", ok: result.ok, cursor: result.cursor, reason: result.reason });
      break;
    }
    case "state-sync": {
      const entry = current(rt);
      send(socket, { type: "sync", sync: stateSync(entry.world) });
      break;
    }
    case "explain": {
      // Causal explanation for a tracked quantity (e.g. "RF:price:grain", "MG:hostility").
      // Uses CE's own attribution; Godot never computes causality.
      const quantity = msg["quantity"] as string;
      if (!quantity) {
        send(socket, { type: "result", ok: false, errors: ["missing quantity"] });
        break;
      }
      const entry = current(rt);
      const explanation = explain(entry.world, quantity);
      send(socket, { type: "explanation", quantity, explanation });
      break;
    }
    case "snapshot": {
      // Mirror the HTTP /snapshot projection (regions incl. infrastructure health)
      // so either transport exposes the same state to the game.
      const entry = current(rt);
      const snap = snapshot(entry.world);
      send(socket, {
        type: "snapshot",
        tick: snap.tick,
        stateHash: stateHash(entry.world),
        traceHash: traceHash(entry.world),
        regions: Object.fromEntries(
          Object.entries(snap.regions).map(([id, r]) => [
            id,
            {
              name: r.name,
              prices: r.prices,
              stocks: r.stocks,
              infrastructure: Object.fromEntries(
                Object.entries(r.infrastructure).map(([sid, s]) => [sid, { type: s.type, health: s.health }]),
              ),
              unrest: r.unrest,
              patrolDemand: r.patrolDemand,
              tradeInvestment: r.tradeInvestment,
            },
          ]),
        ),
        relations: snap.relations,
      });
      break;
    }
    case "resync": {
      const sync = msg["sync"] as Parameters<typeof resync>[2];
      if (!sync) {
        send(socket, { type: "result", ok: false, errors: ["missing sync"] });
        break;
      }
      const entry = current(rt);
      const result = resync(entry.delivery, consumerId, sync);
      send(socket, { type: "result", ok: result.ok, cursor: result.cursor, reason: result.reason });
      break;
    }
    case "checkpoint": {
      const entry = current(rt);
      const cp = createCheckpoint(entry.world, "ws-save");
      rt.checkpoints.set(cp.identity.checkpointId, cp);
      const cpStr = serializeCheckpoint(cp);
      const dlv = serializeDelivery(entry.delivery);
      // Godot's WebSocketPeer drops messages above ~64 KiB. The checkpoint grows
      // with the world (provenance/events), so split it into ~24 KiB chunks that
      // stay comfortably under the limit; delivery state is small and sent whole.
      const CHUNK = 24 * 1024;
      const cid = cp.identity.checkpointId;
      const parts: string[] = [];
      for (let i = 0; i < cpStr.length; i += CHUNK) parts.push(cpStr.slice(i, i + CHUNK));
      parts.forEach((part, index) => {
        send(socket, { type: "checkpoint-part", cid, index, total: parts.length, part });
      });
      send(socket, { type: "checkpointed", cid, delivery: dlv, parts: parts.length });
      break;
    }
    case "restore": {
      try {
        const env = deserializeCheckpoint(msg["checkpoint"] as string);
        if (!env.ok) { send(socket, { type: "result", ok: false, errors: ["invalid checkpoint"] }); break; }
        const validated = validateCheckpoint(env.value);
        if (!validated.ok) { send(socket, { type: "result", ok: false, errors: ["checkpoint validation failed"] }); break; }
        const restored = restoreCheckpoint(validated.value);
        if (!restored.ok) { send(socket, { type: "result", ok: false, errors: ["restore failed"] }); break; }
        const world = restored.value.world;
        const engine = createEngine();
        attachEngine(world, engine);
        let delivery = createDeliveryState();
        if (typeof msg["delivery"] === "string") {
          delivery = deserializeDelivery(msg["delivery"]);
        }
        registerConsumer(delivery, consumerId);
        // Restore replaces the CURRENT timeline's world with the restored one.
        rt.timelines.set(rt.currentTimelineId, { world, engine, delivery });
        send(socket, { type: "restored", tick: world.tick, stateHash: stateHash(world) });
      } catch (e) {
        send(socket, { type: "result", ok: false, errors: [String(e)] });
      }
      break;
    }
    case "ping": {
      const entry = current(rt);
      send(socket, { type: "pong", tick: entry.world.tick, stateHash: stateHash(entry.world) });
      break;
    }
    // ── P-020 branch API ────────────────────────────────────────────────────
    case "fork": {
      // Create a new timeline from a stored checkpoint; switch to it.
      const checkpointId = msg["checkpointId"] as string;
      const discriminator = (msg["discriminator"] as string) ?? "branch";
      const cp = rt.checkpoints.get(checkpointId);
      if (!cp) {
        send(socket, { type: "result", ok: false, errors: ["unknown checkpointId"] });
        break;
      }
      const forked = forkTimeline(cp, discriminator);
      if (!forked.ok) {
        send(socket, { type: "result", ok: false, errors: forked.errors });
        break;
      }
      const { world, engine, timelineId } = forked.value;
      const delivery = createDeliveryState();
      registerConsumer(delivery, consumerId);
      rt.timelines.set(timelineId, { world, engine, delivery });
      rt.currentTimelineId = timelineId;
      send(socket, {
        type: "forked",
        ok: true,
        timelineId,
        parentTimelineId: world.lineage.parentTimelineId,
        tick: world.tick,
        stateHash: stateHash(world),
      });
      pushForConsumer(rt, socket, consumerId, limit);
      break;
    }
    case "rewind": {
      // Rewind the CURRENT timeline to a stored checkpoint (abandons its future).
      const checkpointId = msg["checkpointId"] as string;
      const cp = rt.checkpoints.get(checkpointId);
      if (!cp) {
        send(socket, { type: "result", ok: false, errors: ["unknown checkpointId"] });
        break;
      }
      const entry = current(rt);
      const rewound = rewindTo(cp, entry.world);
      if (!rewound.ok) {
        send(socket, { type: "result", ok: false, errors: rewound.errors });
        break;
      }
      const { world, engine, timelineId, abandonedTimelineId } = rewound.value;
      const delivery = createDeliveryState();
      registerConsumer(delivery, consumerId);
      rt.timelines.set(timelineId, { world, engine, delivery });
      rt.currentTimelineId = timelineId;
      send(socket, {
        type: "rewound",
        ok: true,
        timelineId,
        abandonedTimelineId,
        tick: world.tick,
        stateHash: stateHash(world),
      });
      pushForConsumer(rt, socket, consumerId, limit);
      break;
    }
    case "switch-timeline": {
      const timelineId = msg["timelineId"] as string;
      const target = rt.timelines.get(timelineId);
      if (!target) {
        send(socket, { type: "result", ok: false, errors: ["unknown timelineId"] });
        break;
      }
      rt.currentTimelineId = timelineId;
      registerConsumer(target.delivery, consumerId);
      send(socket, {
        type: "switched",
        ok: true,
        timelineId,
        tick: target.world.tick,
        stateHash: stateHash(target.world),
      });
      pushForConsumer(rt, socket, consumerId, limit);
      break;
    }
    case "list-timelines": {
      const list = [...rt.timelines.entries()].map(([timelineId, entry]) => ({
        timelineId,
        origin: entry.world.lineage.origin,
        parentTimelineId: entry.world.lineage.parentTimelineId,
        parentCheckpointId: entry.world.lineage.parentCheckpointId,
        forkTick: entry.world.lineage.forkTick,
        generation: entry.world.lineage.generation,
        tick: entry.world.tick,
        stateHash: stateHash(entry.world),
        current: timelineId === rt.currentTimelineId,
      }));
      send(socket, { type: "timelines", timelines: list });
      break;
    }
    case "timeline-info": {
      const timelineId = (msg["timelineId"] as string) ?? rt.currentTimelineId;
      const entry = rt.timelines.get(timelineId);
      if (!entry) {
        send(socket, { type: "result", ok: false, errors: ["unknown timelineId"] });
        break;
      }
      send(socket, {
        type: "timeline-info",
        timelineId,
        lineage: entry.world.lineage,
        tick: entry.world.tick,
        stateHash: stateHash(entry.world),
        traceHash: traceHash(entry.world),
        interventionCount: entry.world.interventionHistory.length,
        eventCount: entry.world.events.length,
      });
      break;
    }
    case "compare-timelines": {
      const aId = msg["a"] as string;
      const bId = msg["b"] as string;
      const a = rt.timelines.get(aId);
      const b = rt.timelines.get(bId);
      if (!a || !b) {
        send(socket, { type: "result", ok: false, errors: ["unknown timelineId"] });
        break;
      }
      const physicsEqual =
        a.world.regions["RF"]?.prices["grain"] === b.world.regions["RF"]?.prices["grain"] &&
        a.world.regions["RF"]?.stocks["grain"] === b.world.regions["RF"]?.stocks["grain"] &&
        a.world.relations["MG>RF"] === b.world.relations["MG>RF"];
      send(socket, {
        type: "comparison",
        a: {
          timelineId: aId,
          stateHash: stateHash(a.world),
          traceHash: traceHash(a.world),
          tick: a.world.tick,
          grainPrice: a.world.regions["RF"]?.prices["grain"],
          grainStock: a.world.regions["RF"]?.stocks["grain"],
          hostility: a.world.relations["MG>RF"],
          bridgeIntact: (a.world.regions["RF"]?.infrastructure["grain_road"]?.health ?? 0) > 0,
          eventCount: a.world.events.length,
        },
        b: {
          timelineId: bId,
          stateHash: stateHash(b.world),
          traceHash: traceHash(b.world),
          tick: b.world.tick,
          grainPrice: b.world.regions["RF"]?.prices["grain"],
          grainStock: b.world.regions["RF"]?.stocks["grain"],
          hostility: b.world.relations["MG>RF"],
          bridgeIntact: (b.world.regions["RF"]?.infrastructure["grain_road"]?.health ?? 0) > 0,
          eventCount: b.world.events.length,
        },
        physicsEqual,
        stateHashEqual: stateHash(a.world) === stateHash(b.world),
        traceHashEqual: traceHash(a.world) === traceHash(b.world),
      });
      break;
    }
    default:
      send(socket, { type: "result", ok: false, errors: [`unknown message type: ${String(type)}`] });
  }
}

// ── Factory (used by tests) and standalone entry ───────────────────────────

export function startCeWsServer(opts: CeWsOptions = {}): Promise<CeWsHandle> {
  const port = opts.port ?? 0;
  const seed = opts.seed ?? 42;
  const limit = opts.bufferedAmountLimit ?? 64 * 1024; // 64 KiB default
  const rt = createRuntime(seed);

  const wss = new WebSocketServer({ port, host: "127.0.0.1" });

  wss.on("connection", (socket) => {
    const consumerId = `ws-${++rt.consumerCount}`;
    const entry = current(rt);
    registerConsumer(entry.delivery, consumerId);
    send(socket, {
      type: "welcome",
      consumerId,
      timelineId: rt.currentTimelineId,
      tick: entry.world.tick,
      streamSeq: entry.world.highestEmittedSeq,
      stateHash: stateHash(entry.world),
    });
    // Catch-up on connect: deliver everything already retained (or an explicit gap).
    pushForConsumer(rt, socket, consumerId, limit);

    socket.on("message", (data) => {
      handleMessage(rt, socket, consumerId, data.toString(), limit);
    });
    socket.on("close", () => {
      // DeliveryState is OUTSIDE WorldState: a disconnect must not touch simulation.
      // Cursor persists; reconnect redelivers from it (at-least-once).
      // The consumer may have moved to another timeline since it connected, so mark all of them.
      for (const { delivery } of rt.timelines.values()) {
        const ch = delivery.channels[consumerId];
        if (ch) ch.connected = false;
      }
    });
  });

  return new Promise((resolve) => {
    wss.on("listening", () => {
      const address = wss.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      resolve({
        server: wss,
        port: actualPort,
        async stop() {
          for (const client of wss.clients) client.terminate();
          await new Promise<void>((r) => wss.close(() => r()));
        },
        getWorld: () => current(rt).world,
        getDelivery: () => current(rt).delivery,
        getEngine: () => current(rt).engine,
        getTimelines: () => [...rt.timelines.keys()],
        getCurrentTimelineId: () => rt.currentTimelineId,
      });
    });
  });
}

// Standalone entry: npx tsx src/poc/ce-ws-server.ts
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop() ?? "");
if (isMain) {
  const PORT = 7778;
  startCeWsServer({ port: PORT, seed: 42 }).then((h) => {
    console.log(`CE WebSocket server running on ws://127.0.0.1:${h.port}`);
    console.log(`  (also reachable at ws://127.0.0.1:${PORT})`);
  });
}
