import { describe, it } from "vitest";

import { ExposedPortSchema } from "../src/index.js";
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
  url: "https://sandbox.example.test/",
  access: "sandboxd-authenticated",
  protocols: ["http", "websocket"],
} as const;

describe("ExposedPort (§11)", () => {
  it.each([
    ["the canonical form", BASE],
    ["http only", withField(BASE, { protocols: ["http"] })],
    ["a url with a path", withField(BASE, { url: "https://sandbox.example.test/preview" })],
    ["a url with a trailing slash", withField(BASE, { url: "https://sandbox.example.test/" })],
  ])("accepts %s", (_label, value) => {
    expectAccepts(ExposedPortSchema, value);
  });

  it.each([
    ["a guest port other than 8787 (§11)", withField(BASE, { guestPort: 3000 })],
    ["a stringified guest port", withField(BASE, { guestPort: "8787" })],
    ["a stronger access claim (§11)", withField(BASE, { access: "authenticated" })],
    ["a public access claim", withField(BASE, { access: "explicitly-public" })],
    ["an authenticated boolean instead of the literal", withField(BASE, { access: true })],
    ["http", withField(BASE, { url: "http://sandbox.example.test/" })],
    ["an insecure url", withField(BASE, { url: "http://sandbox.example.test/" })],
    ["an unknown protocol", withField(BASE, { protocols: ["grpc"] })],
    ["duplicate protocols", withField(BASE, { protocols: ["http", "http"] })],
    ["an empty protocol list", withField(BASE, { protocols: [] })],
    ["a protocol string instead of an array", withField(BASE, { protocols: "http" })],
    ["a malformed displayName", withField(BASE, { displayName: "Brave-Otter-A2B3" })],
    ["a missing url", without(BASE, "url")],
    ["a missing access", without(BASE, "access")],
    ["an unknown key", withField(BASE, { publicUrl: "https://example.com" })],
    ["a host port field", withField(BASE, { hostPort: 42000 })],
  ])("rejects %s", (_label, value) => {
    expectRejects(ExposedPortSchema, value);
  });
});
