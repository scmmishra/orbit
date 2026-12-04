import { existsSync, mkdirSync, readFileSync } from "node:fs";

// Helpers for the folders and JSON files that the core and its hosts keep.

// Private to the user: a folder may hold credentials, transcripts or shell state.
export function ensureDir(path: string) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

// A JSON object, such as a settings file, a group of settings in it, or a tool call's input.
export type JsonObject = { [key: string]: unknown };
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
