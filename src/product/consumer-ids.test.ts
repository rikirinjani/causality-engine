/**
 * NCR-2026-002: a consumer whose id matches an Object.prototype property name was never
 * registered, so it silently received no events. "game" is the control.
 */
import { describe, it, expect } from "vitest";
import { createGame, intervene, openEventStream, step } from "../api/product.js";
import {
  createDeliveryState, deserializeDelivery, disconnect, poll, reconnect, registerConsumer, serializeDelivery,
} from "../core/delivery.js";
import { stateHash, traceHash } from "../core/hash.js";

const IDS = ["game", "constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"];

function played(consumerId: string) {
  const game = createGame({ seed: 42, consumerId });
  intervene(game, {
    action: "destroy_infrastructure",
    target: { type: "infrastructure", id: "grain_road" },
    location: "RF",
  });
  step(game, 5);
  return game;
}

describe.each(IDS)("consumer id %s (NCR-2026-002)", (id) => {
  it("receives, acknowledges and does not re-receive events", () => {
    const stream = openEventStream(played(id));
    const seen: number[] = [];
    const report = stream.drain((_event, meta) => seen.push(meta.streamSeq));
    expect(report).toMatchObject({ status: "events", delivered: 8, acked: true });
    expect(seen).toHaveLength(8);
    expect(stream.cursor().afterSeq).toBe(report.highestSeq);
    expect(stream.next().status).toBe("caught_up");
  });

  it("recovers from a state sync", () => {
    expect(openEventStream(played(id)).recover()).toEqual({ ok: true });
  });

  it("keeps its cursor through a save and load of the delivery state", () => {
    const game = played(id);
    openEventStream(game).drain(() => {});
    const cursor = openEventStream(game).cursor();
    const loaded = deserializeDelivery(serializeDelivery(game.delivery));
    expect(Object.keys(loaded.channels)).toEqual([id]);
    expect(registerConsumer(loaded, id).acked).toEqual(cursor);
    expect(poll(game.world, loaded, id).status).toBe("caught_up");
  });

  it("registers once, and disconnect stays on its own channel", () => {
    const delivery = createDeliveryState();
    const channel = registerConsumer(delivery, id);
    expect(channel.consumerId).toBe(id);
    expect(registerConsumer(delivery, id)).toBe(channel);
    expect(Object.getPrototypeOf(delivery.channels)).toBe(Object.prototype);
    disconnect(delivery, id);
    expect(channel.connected).toBe(false);
    expect(registerConsumer(delivery, "other").connected).toBe(true);
    reconnect(delivery, id);
    expect(channel.connected).toBe(true);
    expect("connected" in {}).toBe(false);
  });

  it("does not affect the world", () => {
    const control = played("game");
    const game = played(id);
    expect(stateHash(game.world)).toBe(stateHash(control.world));
    expect(traceHash(game.world)).toBe(traceHash(control.world));
  });
});

it("keeps several such consumers independent", () => {
  const { world } = played("game");
  const delivery = createDeliveryState();
  for (const id of IDS) expect(poll(world, delivery, id).attempts).toHaveLength(8);
  expect(Object.keys(delivery.channels).sort()).toEqual([...IDS].sort());
});
