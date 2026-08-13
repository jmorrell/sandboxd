
import { z } from "zod";

export const OPERATION_KINDS = [
  "create",
  "update-metadata",
  "exec",
  "cancel",
  "put-workspace",
  "checkpoint-workspace",
  "restore-checkpoint",
  "write-file",
  "stop",
  "start",
  "destroy",
  "fence-advance",
  "test-effect",
] as const;

export type OperationKind = (typeof OPERATION_KINDS)[number];

const OperationKindSchema = z.enum(OPERATION_KINDS);

export function isOperationKind<T>(value: T): value is T & OperationKind {
  return OperationKindSchema.safeParse(value).success;
}
