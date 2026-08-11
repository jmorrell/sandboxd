/**
 * Protocol version. SPEC.md §6.3: "`protocolVersion` lives in
 * `capabilities()` (§6.4)"; §6 key rules: "clients reject an unrecognized
 * `protocolVersion`".
 */
export const PROTOCOL_VERSION = 1 as const;

export type ProtocolVersion = typeof PROTOCOL_VERSION;
