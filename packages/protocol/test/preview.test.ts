import { describe, it } from "vitest";

import { PreviewInfoSchema } from "../src/index.js";
import {
  expectAccepts,
  expectRejects,
  VALID_DISPLAY_NAME,
  withField,
  without,
} from "./helpers.js";

const BASE = {
  displayName: VALID_DISPLAY_NAME,
  guestPort: 8787,
  localUrl: "http://127.0.0.1:42000",
  access: "loopback-unauthenticated",
  protocols: ["http", "websocket", "tcp"],
} as const;

describe("PreviewInfo (§11)", () => {
  it.each([
    ["the canonical form", BASE],
    ["http only", withField(BASE, { protocols: ["http"] })],
    ["a url with a path", withField(BASE, { localUrl: "http://127.0.0.1:42099/preview" })],
    ["a url with a trailing slash", withField(BASE, { localUrl: "http://127.0.0.1:42000/" })],
    ["a port outside the daemon's allocation window", withField(BASE, { localUrl: "http://127.0.0.1:8080" })],
  ])("accepts %s", (_label, value) => {
    expectAccepts(PreviewInfoSchema, value);
  });

  it.each([
    ["a guest port other than 8787 (§11)", withField(BASE, { guestPort: 3000 })],
    ["a stringified guest port", withField(BASE, { guestPort: "8787" })],
    ["a stronger access claim (§11)", withField(BASE, { access: "authenticated-session" })],
    ["a public access claim", withField(BASE, { access: "explicitly-public" })],
    ["an authenticated boolean instead of the literal", withField(BASE, { access: true })],
    ["https", withField(BASE, { localUrl: "https://127.0.0.1:42000" })],
    ["localhost instead of 127.0.0.1", withField(BASE, { localUrl: "http://localhost:42000" })],
    ["a non-loopback host", withField(BASE, { localUrl: "http://192.168.1.5:42000" })],
    ["0.0.0.0", withField(BASE, { localUrl: "http://0.0.0.0:42000" })],
    ["an IPv6 loopback literal", withField(BASE, { localUrl: "http://[::1]:42000" })],
    ["a userinfo-smuggled host", withField(BASE, { localUrl: "http://127.0.0.1:42000@evil.example" })],
    ["a missing port", withField(BASE, { localUrl: "http://127.0.0.1" })],
    ["a port out of range", withField(BASE, { localUrl: "http://127.0.0.1:70000" })],
    ["a non-numeric port", withField(BASE, { localUrl: "http://127.0.0.1:abc" })],
    ["an empty url", withField(BASE, { localUrl: "" })],
    ["an unknown protocol", withField(BASE, { protocols: ["grpc"] })],
    ["duplicate protocols", withField(BASE, { protocols: ["http", "http"] })],
    ["an empty protocol list", withField(BASE, { protocols: [] })],
    ["a protocol string instead of an array", withField(BASE, { protocols: "http" })],
    ["a malformed displayName", withField(BASE, { displayName: "Brave-Otter-A2B3" })],
    ["a missing localUrl", without(BASE, "localUrl")],
    ["a missing access", without(BASE, "access")],
    ["an unknown key", withField(BASE, { publicUrl: "https://example.com" })],
    ["a host port field", withField(BASE, { hostPort: 42000 })],
  ])("rejects %s", (_label, value) => {
    expectRejects(PreviewInfoSchema, value);
  });
});
