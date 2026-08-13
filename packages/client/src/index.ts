/**
 * `@sandboxd/client` — the typed sandboxd client.
 *
 * A thin protocol consumer: it opens the transport, presents the dev
 * grant, and returns typed stubs for the capabilities the daemon serves.
 * No policy, no journal access, no authority of its own.
 */

export * from "./client.js";
