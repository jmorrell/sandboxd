/** HTTPS ingress for a sandbox guest port. */

import { z } from "zod";

import { DisplayNameSchema } from "../identifiers.js";
import { PREVIEW_GUEST_PORT } from "./sandbox.js";

/** Legacy local allocation policy; not part of the portable ExposedPort URL. */
export const PREVIEW_HOST_PORT_RANGE = Object.freeze({ min: 42_000, max: 42_099 });

export const EXPOSED_PORT_PROTOCOLS = ["http", "websocket"] as const;
export type ExposedPortProtocol = (typeof EXPOSED_PORT_PROTOCOLS)[number];
export const ExposedPortProtocolSchema = z.enum(EXPOSED_PORT_PROTOCOLS);

export const EXPOSED_PORT_ACCESS = [
  "sandboxd-authenticated",
  "provider-authenticated",
  "public",
] as const;
export type ExposedPortAccess = (typeof EXPOSED_PORT_ACCESS)[number];
export const ExposedPortAccessSchema = z.enum(EXPOSED_PORT_ACCESS);

/** Provider or sandboxd-owned HTTPS endpoint; credentials never travel in it. */
export const ExposedPortUrlSchema = z
  .string()
  .max(2048)
  .url()
  .refine((value) => value.startsWith("https://"), {
    error: "url must be an HTTPS endpoint",
  })
  .refine((value) => {
    const parsed = new URL(value);
    return parsed.username.length === 0 && parsed.password.length === 0;
  }, {
    error: "url must not contain credentials",
  });

export const ExposedPortSchema = z.strictObject({
  displayName: DisplayNameSchema,
  guestPort: z.literal(PREVIEW_GUEST_PORT),
  url: ExposedPortUrlSchema,
  access: ExposedPortAccessSchema,
  protocols: z
    .array(ExposedPortProtocolSchema)
    .min(1)
    .max(EXPOSED_PORT_PROTOCOLS.length)
    .refine((values) => new Set(values).size === values.length, {
      error: "protocols must not contain duplicates",
    }),
});

export type ExposedPort = z.infer<typeof ExposedPortSchema>;
