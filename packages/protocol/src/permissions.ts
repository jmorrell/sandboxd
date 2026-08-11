/**
 * The closed permission set and ref policy schema.
 *
 * SPEC.md §6 key rules: "**Closed permission set, checked at every public
 * method** [R1-2]: `inspect`, `exec`, `command.read`, `command.cancel`,
 * `workspace.read`, `workspace.write`, `lifecycle`. A ref's `policy_json`
 * stores its subset".
 */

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

/**
 * A ref's policy: a non-empty, duplicate-free subset of {@link PERMISSIONS}.
 *
 * Judgment calls (SPEC.md does not state either explicitly):
 * - **Non-empty**: a ref carrying zero permissions can do nothing at all;
 *   minting one is a bug, not a policy. Full revocation is expressed by
 *   `revoked_at` (§8.6), never by an empty policy.
 * - **Duplicate-free**: `policy_json` is a set; duplicates would make two
 *   byte-different encodings mean the same thing, which matters because the
 *   policy participates in stored ref rows.
 *
 * The array form (rather than a set of booleans) mirrors §8.1's
 * `policy_json` column and keeps the wire encoding canonical when sorted.
 */
export const PermissionPolicySchema = z
  .array(PermissionSchema)
  .min(1)
  .max(PERMISSIONS.length)
  .refine((values) => new Set(values).size === values.length, {
    error: "permissions must not contain duplicates",
  });

export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;

/**
 * The read subset an attenuated (stale-generation) target retains.
 *
 * SPEC.md §8.7 names it as "(`inspect`, `command.read`, `events`,
 * `workspace.read`)". `events` is not a member of the §6 closed permission
 * set; it is the `Command.events` method, which §6 governs with
 * `command.read`. This constant therefore maps §8.7's four names onto the
 * three closed permissions that express them — flagged as a spec ambiguity.
 */
export const READ_ONLY_PERMISSIONS = [
  "inspect",
  "command.read",
  "workspace.read",
] as const satisfies readonly Permission[];

/** SPEC.md §8.7: "`cancel` is a write." */
export const WRITE_PERMISSIONS = [
  "exec",
  "command.cancel",
  "workspace.write",
  "lifecycle",
] as const satisfies readonly Permission[];
