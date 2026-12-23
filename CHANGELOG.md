# Changelog

All notable changes to Causality Engine.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.0.0-rc.3] — 2026-12-23

Third release candidate. Two engine fixes and a repaired WebSocket server; no API
changes. Use this instead of `1.0.0-rc.1` and `1.0.0-rc.2`, which contain both
engine defects.

### Fixed

- **Actions could name things that do not exist (NCR-2026-003).** An intervention
  whose region, structure, entity or action was called `__proto__`, `constructor`
  or another name every JavaScript object inherits could be accepted, or throw a
  `TypeError`. An accepted one could write onto `Object.prototype` and change the
  hashes of other worlds in the same process. These names are now refused with the
  usual error, such as `unknown region __proto__`.
- **Consumers with such an id got no events (NCR-2026-002).** They were never
  registered and showed as disconnected. They now work like any other consumer.
- **WebSocket server (repository only, not in the npm package).** The server
  behind `npm run serve` lacked the explain, fork, rewind and timeline messages that
  the Godot addon sends and the docs describe. They are restored.

### Changed

- **WebSocket server:** a checkpoint now arrives as `checkpoint-part` messages
  followed by `checkpointed` with `cid` and `parts`. `checkpointed` no longer
  carries the checkpoint itself. The Godot addon already handles this; a client of
  your own that reads `checkpointed.checkpoint` needs updating.

### Compatibility

- `stateHash` and `traceHash` values are unchanged for normal ids, so existing
  saves, replay baselines and checkpoints stay valid.
- The Godot addon code is unchanged since `1.0.0-rc.2`.

### Known issues

- `inspect()` leaves out a relation named `__proto__`.
- `explain()` reports `incomplete: true` for a quantity named after an inherited
  property, such as `constructor`.
- The older demo adapter `src/poc/godot/ce_ws_adapter.gd` cannot save with the
  restored server. Use the addon.

### Added

- Regression tests for both fixes and for the restored server messages.

---

## [1.0.0-rc.2] — 2026-12-23

Second release candidate. A single engine fix; no API changes.

### Fixed

- **Installation guide.** It said CE was not on npm. It now leads with
  `npm install causality-engine`.
- **State hash collision on an own `__proto__` key (NCR-2026-001).** The
  canonical key sort in `src/core/hash.ts` copied keys by plain assignment, so an
  own `__proto__` data key hit the inherited setter and vanished from the hashed
  form. Two different worlds could then share a `stateHash`. The key is now
  copied with `Object.defineProperty`; every other key takes the unchanged path.

### Compatibility

- `stateHash` and `traceHash` values are unchanged for any state that has no own
  `__proto__` key, so existing saves, replay baselines and checkpoints stay valid.
  Only state that carries such a key hashes differently, which is the fix.
- `1.0.0-rc.1` on npm contains the bug. Use `1.0.0-rc.2` or later.

### Added

- Regression tests for the fix, a persistence-equivalence gate
  (checkpoint → reload → resume matches an uninterrupted run), and a red/green
  reproducer (`src/poc/proto-complete-repro.ts`).

---

## [1.0.0-rc.1] — 2026-09-02

First release candidate. The engine architecture is research-frozen; this
candidate is about distribution, not capability.

### Added

- **Product API** (`causality-engine/product`) — the supported surface for game
  developers. Nine modules covering runtime, configuration, action catalog,
  intervention ergonomics, event streaming, persistence, timelines, inspection,
  and causal explanation.
- **Godot addon** (`godot/addons/causality_engine/`) — installable Godot 4 addon.
  `CeClient` provides transport, projection, reconnection, and the full CE API
  over WebSocket. `Quantity` provides typed key builders for `explain()`.
- **Godot sample** (`godot/sample/`) — minimal six-step integration plus a
  headless verification driver with 23 assertions.
- **Documentation** — Getting Started, API Reference, Compatibility,
  Installation, Runtime Requirements, Godot Integration, Deployment,
  Troubleshooting.
- **Package exports** — `.` and `./product` for the product surface, `./engine`
  for adapter authors needing low-level delivery or lifecycle control.
- **Build configuration** — `tsconfig.build.json` emits only shippable code;
  proof-of-concept tools and tests are excluded from the published artifact.
- **Verification scripts** — `verify:replay`, `verify:invariants`,
  `verify:release`.
- **CI** — GitHub Actions workflow running the full verification suite from a
  clean checkout.

### Engine capabilities (established pre-1.0, unchanged)

- Deterministic causal propagation: same seed + same config + same interventions
  produce the same `stateHash` at every tick.
- Causal quota architecture — interventions accumulate as pressure in per-region,
  per-domain ledgers; resolution fires on threshold crossing.
- Structured provenance DAG with retrospective attribution via `explain()`.
- Branching and rewind as first-class world operations with content-derived
  timeline identity.
- Bounded event retention with explicit gap reporting — eviction is never silent.
- At-least-once event delivery with stable stream coordinates and explicit
  acknowledgement.
- Transport independence: HTTP polling and WebSocket push expose identical causal
  semantics.
- Schema migration for saved worlds (current schema version 7).

### Known limitations

- **The WebSocket runtime has no authentication.** It binds `127.0.0.1` by
  default. Exposing it beyond localhost requires a security layer that is not
  part of CE v1.0.
- Single process. No IPC, no distributed simulation, no multiplayer.
- At-least-once delivery, not exactly-once. Consumers must tolerate redelivery.
- Bounded event and provenance records. Eviction is reported, not prevented.
- No formal determinism proof. Empirically validated on macOS arm64 and
  Windows x64.
- Not a game engine — no rendering, animation, input, or audio.
- Single-scenario vertical slice. Scalability to large worlds is not established.
- `tsc --noEmit` reports pre-existing type errors in `src/poc` tooling. Those
  files are excluded from the published build and from the release check.

### Not yet done

- Not published to npm.
- Not submitted to the Godot Asset Library.
- Godot support matrix limited to versions actually tested — see
  `docs/RUNTIME-REQUIREMENTS.md`.

---

## Pre-1.0 history

Development proceeded as numbered research passes (P-001 … P-023). Each pass
produced a report under `docs/`. Notable gates:

| Pass | Outcome |
|------|---------|
| P-009 | Reconnaissance synthesis; architecture settled |
| P-011 | Headless CE runtime — simulation independent of any host process |
| P-014 | Godot feasibility; deterministic replay baseline `5404d32e` established |
| P-017 | WebSocket event push accepted with caveats |
| P-018 | First playable vertical slice |
| P-019 | Research audit; 12 architectural invariants frozen |
| P-020 | Branching gameplay; adversarial branch/rewind testing |
| P-021 | Paper package and productization analysis |
| P-022 | Product API — integration-ready |
| P-023 | Godot distribution package — distribution-ready |

The engine has been research-frozen since P-019. Changes after that point are
product, packaging, and documentation work; the 12 frozen invariants are
unchanged.

[1.0.0-rc.3]: https://github.com/rikirinjani/causality-engine/releases/tag/v1.0.0-rc.3
[1.0.0-rc.2]: https://github.com/rikirinjani/causality-engine/releases/tag/v1.0.0-rc.2
[1.0.0-rc.1]: https://github.com/rikirinjani/causality-engine/releases/tag/v1.0.0-rc.1
