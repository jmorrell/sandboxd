/**
 * `@sandboxd/client` — the milestone-one test client (SPEC.md §5).
 *
 * A thin protocol consumer: it opens the §6.2 transport, presents the §12 dev
 * grant, and returns typed stubs for the §6 capabilities the daemon serves.
 * No policy, no journal access, no authority of its own.
 */

export * from "./client.js";
