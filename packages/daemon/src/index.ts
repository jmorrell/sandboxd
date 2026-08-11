/**
 * `@sandboxd/daemon` — the durability core (SPEC.md §8.1–§8.3, §8.7).
 *
 * Implemented so far: the injectable {@link Clock} and {@link FaultInjector}
 * seams (§5), the SQLite journal and its schema (§8.1), canonical params
 * hashing (§8.2), the per-session mutex (§8.3), the three-phase operation
 * envelope with idempotent replay and fencing (§8.2, §8.3, §8.7), and the
 * operation ledger (§8.2 [rev-6], §13).
 *
 * Deliberately absent, with seams left for them: startup recovery (§8.4),
 * `FakeBackend`/`SmolLocalBackend` (§5), sturdy refs and names (§7, §8.6), and
 * the Cap'n Web RPC targets (§6).
 */

export * from "./clock.js";
export * from "./errors.js";
export * from "./faults.js";
export * from "./json.js";
export * from "./journal/db.js";
export * from "./journal/params-hash.js";
export * from "./journal/schema.js";
export * from "./operations/envelope.js";
export * from "./operations/kinds.js";
export * from "./operations/ledger.js";
export * from "./sessions/mutex.js";
