/**
 * NCR-2026-003: actions naming something every object inherits ("__proto__", "constructor", ...)
 * were accepted as if it existed, and wrote onto objects shared by the whole process, which
 * changed the hashes of unrelated worlds.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGame, intervene, step } from "../api/product.js";
import { submitBatch, submitIntervention } from "../core/world.js";
import { stateHash, traceHash } from "../core/hash.js";
import type { Intervention, WorldState } from "../core/types.js";

const NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty"];

type Spec = Parameters<typeof intervene>[1];

/** Every action, with the bad name in each position it can take. */
const attempts = (name: string): Array<[string, Spec, string]> => [
  ["rally region", { action: "hold_public_rally", target: { type: "region", id: name }, location: name }, `unknown region ${name}`],
  ["subsidy region", { action: "grant_merchant_subsidy", target: { type: "region", id: name }, location: name }, `unknown region ${name}`],
  ["structure", { action: "destroy_infrastructure", target: { type: "infrastructure", id: name }, location: "RF" }, `infrastructure ${name} not found in RF`],
  ["structure location", { action: "destroy_infrastructure", target: { type: "infrastructure", id: "grain_road" }, location: name }, `unknown region ${name}`],
  ["entity", { action: "kill_entity", target: { type: "entity", id: name }, location: "RF" }, `entity ${name} not found`],
];

/** The replay-baseline scenario in a fresh world. */
function reference() {
  const game = createGame({ seed: 42 });
  const result = intervene(game, {
    action: "destroy_infrastructure", target: { type: "infrastructure", id: "grain_road" }, location: "RF",
  });
  step(game, 5);
  return { ok: result.ok, state: stateHash(game.world), trace: traceHash(game.world) };
}

const SHARED = [Object.prototype, Object, Object.prototype.toString, Object.prototype.hasOwnProperty] as object[];
let before: string[][];
const added = () => SHARED.map((o, i) => Object.getOwnPropertyNames(o).filter((k) => !before[i]!.includes(k)));

beforeEach(() => { before = SHARED.map((o) => Object.getOwnPropertyNames(o)); });
afterEach(() => {
  // On failure, do not let the pollution spill into the next test.
  added().forEach((keys, i) => { for (const k of keys) delete (SHARED[i] as Record<string, unknown>)[k]; });
});

describe.each(NAMES)("intervention naming %s", (name) => {
  it.each(attempts(name))("refuses it as %s and changes nothing", (_label, spec, error) => {
    const game = createGame({ seed: 42 });
    const [state, trace] = [stateHash(game.world), traceHash(game.world)];
    expect(intervene(game, spec)).toMatchObject({ ok: false, errors: [error] });
    expect([stateHash(game.world), traceHash(game.world)]).toEqual([state, trace]);
    expect(added()).toEqual([[], [], [], []]);
  });

  it("leaves other worlds in the process unchanged", () => {
    const expected = reference();
    expect(expected.ok).toBe(true);
    expect(expected.state.startsWith("5404d32e")).toBe(true);
    const bad = createGame({ seed: 7 });
    for (const [, spec] of attempts(name)) {
      try { intervene(bad, spec); } catch { /* refusal is asserted above */ }
    }
    step(bad, 2);
    expect(reference()).toEqual(expected);
  });

  it("is refused as an action name by the engine API", () => {
    const game = createGame({ seed: 42 });
    const iv = {
      id: "x", tick: 0, actor: "player", action: name, target: { type: "region", id: "RF" }, location: "RF",
      magnitude: 1, causalDomains: [], provenance: { submittedAtTick: 0, sequence: 0 },
    } as Intervention;
    expect(submitIntervention(game.world, iv, game.engine)).toEqual({ ok: false, errors: [`unknown action: ${name}`] });
  });
});

it("a refused action in a batch does not stop the others", () => {
  const game = createGame({ seed: 42 });
  const iv = (id: string, region: string) => ({
    id, tick: 0, actor: "player", action: "hold_public_rally", target: { type: "region", id: region }, location: region,
    magnitude: 1, causalDomains: [], provenance: { submittedAtTick: 0, sequence: 0 },
  }) as Intervention;
  const results = submitBatch(game.world, [iv("a", "__proto__"), iv("b", "RF")], game.engine);
  expect(results.map((r) => [r.id, r.ok])).toEqual([["a", false], ["b", true]]);
});

it("a world that really contains a region with such a name keeps its pressure to itself", () => {
  const game = createGame({ seed: 42 });
  const world: WorldState = game.world;
  for (const name of ["__proto__", "constructor"]) {
    Object.defineProperty(world.regions, name, {
      value: { ...structuredClone(world.regions["RF"]!), id: name }, enumerable: true, writable: true, configurable: true,
    });
    expect(intervene(game, { action: "hold_public_rally", target: { type: "region", id: name }, location: name }).ok).toBe(true);
    expect(Object.hasOwn(world.pendingContributions, name)).toBe(true);
  }
  expect(added()).toEqual([[], [], [], []]);
});
