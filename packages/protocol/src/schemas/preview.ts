/**
 * `PreviewInfo`. SPEC.md §11.
 */

import { z } from "zod";

import { DisplayNameSchema } from "../identifiers.js";
import { PREVIEW_GUEST_PORT } from "./sandbox.js";

/** SPEC.md §11: the daemon allocates a host port from 42000–42099. */
export const PREVIEW_HOST_PORT_RANGE = Object.freeze({ min: 42_000, max: 42_099 });

/**
 * The loopback URL form. SPEC.md §11 requires loopback binding [A0 F8] and
 * §2 records that the port is reachable by any local user.
 *
 * Judgment call: the URL is validated as `http://127.0.0.1:<port>` with an
 * optional path, and the port is only required to be a valid TCP port — not
 * constrained to {@link PREVIEW_HOST_PORT_RANGE}. The 42000–42099 window is
 * daemon allocation policy (§11), and pinning it in the protocol would make
 * widening the pool a protocol change. The literal `127.0.0.1` (rather than
 * `localhost`) is required so the address cannot be resolver-dependent.
 */
export const LOOPBACK_URL_PATTERN = /^http:\/\/127\.0\.0\.1:(\d{1,5})(\/[\x21-\x7e]*)?$/u;

export const LoopbackUrlSchema = z
  .string()
  .max(2048)
  .regex(LOOPBACK_URL_PATTERN, {
    error: "localUrl must be an http://127.0.0.1:<port> loopback URL",
  })
  .refine(
    (value) => {
      const match = LOOPBACK_URL_PATTERN.exec(value);
      if (match === null) return false;
      const port = Number(match[1]);
      return Number.isInteger(port) && port >= 1 && port <= 65_535;
    },
    { error: "localUrl port must be in 1–65535" },
  );

export const PREVIEW_PROTOCOLS = ["http", "websocket", "tcp"] as const;
export type PreviewProtocol = (typeof PREVIEW_PROTOCOLS)[number];
export const PreviewProtocolSchema = z.enum(PREVIEW_PROTOCOLS);

/**
 * Transcribed from SPEC.md §11:
 *
 * ```ts
 * interface PreviewInfo {
 *   displayName: string;
 *   guestPort: 8787;
 *   localUrl: string;
 *   access: "loopback-unauthenticated";
 *   protocols: ("http" | "websocket" | "tcp")[];
 * }
 * ```
 *
 * `access` is a literal so a backend can never quietly imply a stronger
 * guarantee: §11 states "A backend must not advertise `authenticated: true`
 * when it returns only an unguessable or loopback URL."
 */
export const PreviewInfoSchema = z.strictObject({
  displayName: DisplayNameSchema,
  guestPort: z.literal(PREVIEW_GUEST_PORT),
  localUrl: LoopbackUrlSchema,
  access: z.literal("loopback-unauthenticated"),
  protocols: z
    .array(PreviewProtocolSchema)
    .min(1)
    .max(PREVIEW_PROTOCOLS.length)
    .refine((values) => new Set(values).size === values.length, {
      error: "protocols must not contain duplicates",
    }),
});

export type PreviewInfo = z.infer<typeof PreviewInfoSchema>;
