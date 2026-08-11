/**
 * The wire-level (info) portion of `RestoredTarget`. SPEC.md §6, §6.3.
 *
 * The full `RestoredTarget` (see `interfaces.ts`) also carries a live
 * capability — `session` or `command` — which is a Cap'n Web object, not a
 * pass-by-value payload, so it cannot be zod-validated. This schema covers
 * exactly the by-value half: the discriminant and the `*Info` snapshot.
 *
 * SPEC.md §6: "discriminated: refs are opaque to callers" — the caller learns
 * what a ref pointed at only from `kind`.
 */

import { z } from "zod";

import { CommandInfoSchema } from "./command.js";
import { SandboxInfoSchema } from "./sandbox.js";

export const RESTORED_TARGET_KINDS = ["session", "command"] as const;
export type RestoredTargetKind = (typeof RESTORED_TARGET_KINDS)[number];

export const RestoredTargetInfoSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("session"),
    info: SandboxInfoSchema,
  }),
  z.strictObject({
    kind: z.literal("command"),
    info: CommandInfoSchema,
  }),
]);

export type RestoredTargetInfo = z.infer<typeof RestoredTargetInfoSchema>;
