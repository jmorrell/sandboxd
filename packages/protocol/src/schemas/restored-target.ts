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
