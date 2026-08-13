import { z } from "zod";

export const PERMISSIONS = [
  "inspect",
  "exec",
  "command.read",
  "command.cancel",
  "workspace.read",
  "workspace.write",
  "lifecycle",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PermissionSchema = z.enum(PERMISSIONS);

export const PermissionPolicySchema = z
  .array(PermissionSchema)
  .min(1)
  .max(PERMISSIONS.length)
  .refine((values) => new Set(values).size === values.length, {
    error: "permissions must not contain duplicates",
  });

export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

export const READ_ONLY_PERMISSIONS = [
  "inspect",
  "command.read",
  "workspace.read",
] as const satisfies readonly Permission[];

export const WRITE_PERMISSIONS = [
  "exec",
  "command.cancel",
  "workspace.write",
  "lifecycle",
] as const satisfies readonly Permission[];
