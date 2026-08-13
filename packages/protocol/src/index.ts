/**
 * `@sandboxd/protocol` — runtime-neutral wire schemas, vocabularies and
 * capability interfaces for sandboxd.
 *
 * The package imports nothing but `zod`. Zod schemas are the single source of
 * truth for wire validation; every TypeScript type here derives from one.
 */

export * from "./version.js";
export * from "./primitives.js";
export * from "./permissions.js";
export * from "./identifiers.js";
export * from "./reason-codes.js";
export * from "./states.js";
export * from "./errors.js";
export * from "./capabilities.js";
export * from "./schemas/sandbox.js";
export * from "./schemas/command.js";
export * from "./schemas/workspace.js";
export * from "./schemas/files.js";
export * from "./schemas/preview.js";
export * from "./schemas/restored-target.js";
export * from "./interfaces.js";
