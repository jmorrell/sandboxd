/**
 * The JSON value model used for everything the journal persists as text
 * (`operations.result_json`, `events.detail_json`, `sturdy_refs.policy_json`).
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

export interface JsonObject {
  [key: string]: JsonValue;
}

/** Parse a `*_json` column, treating SQL NULL as `null`. */
export function parseJsonColumn(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new TypeError("journal JSON column was not TEXT");
  }
  return JSON.parse(value) as JsonValue;
}
