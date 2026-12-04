import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  EFFORTS,
  ensureDir,
  isObject,
  PERMISSION_MODES,
  readJson,
  ruleProblems,
  type Effort,
  type PermissionMode,
  type Settings,
} from "./core";

export const ORBIT_HOME = process.env.ORBIT_HOME ?? join(homedir(), ".orbit");

// orbit's home is also the core's home. These are the terminal app's own files in it. The core
// works out the paths of its own files.
export const paths = {
  settings: join(ORBIT_HOME, "settings.json"),
  history: join(ORBIT_HOME, "history"),
  credentials: join(ORBIT_HOME, "credentials"),
};

// settings.json: the core's settings, and the terminal's bell.
export type OrbitSettings = Settings & { bell: boolean };

const DEFAULTS: OrbitSettings = { ...DEFAULT_SETTINGS, bell: true };

// settings.json, then ORBIT_* environment variables, then command-line flags.
export function loadSettings(flags: Partial<OrbitSettings> = {}): OrbitSettings {
  const file = readJson<Partial<OrbitSettings>>(paths.settings, {});
  const env: Partial<OrbitSettings> = {};
  if (process.env.ORBIT_MODEL) env.model = process.env.ORBIT_MODEL;
  if (process.env.ORBIT_EFFORT) env.effort = process.env.ORBIT_EFFORT as Effort;
  if (process.env.ORBIT_PERMISSION_MODE) env.permission_mode = process.env.ORBIT_PERMISSION_MODE as PermissionMode;
  const merged = { ...DEFAULTS, ...file, ...env, ...stripUndefined(flags) };
  if (!EFFORTS.includes(merged.effort)) merged.effort = DEFAULTS.effort;
  if (!PERMISSION_MODES.includes(merged.permission_mode)) merged.permission_mode = DEFAULTS.permission_mode;
  return merged;
}

const stripUndefined = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;

export async function saveSetting<K extends keyof OrbitSettings>(key: K, value: OrbitSettings[K]) {
  ensureDir(ORBIT_HOME);
  const file = readJson<Partial<OrbitSettings>>(paths.settings, {});
  file[key] = value;
  await Bun.write(paths.settings, `${JSON.stringify(file, null, 2)}\n`);
}

const oneOf = (options: readonly string[]) => (value: unknown) =>
  options.includes(value as string) ? null : `must be one of ${options.join(", ")}`;
const aString = (value: unknown) => (typeof value === "string" ? null : "must be a string");
const anObject = (value: unknown) => (isObject(value) ? null : "must be an object");

const aBoolean = (value: unknown) => (typeof value === "boolean" ? null : "must be true or false");

const SETTING_CHECKS = new Map<string, (value: unknown) => string | null>([
  ["model", aString],
  ["effort", oneOf(EFFORTS)],
  ["permission_mode", oneOf(PERMISSION_MODES)],
  ["permission", anObject],
  ["bell", aBoolean],
]);

export const isSetting = (key: string) => SETTING_CHECKS.has(key);

// What's wrong with one setting, or null.
export function checkSetting(key: string, value: unknown) {
  const check = SETTING_CHECKS.get(key);
  if (!check) return `${key} isn't a setting`;
  const problem = check(value);
  return problem && `${key} ${problem}`;
}

// What's wrong with the text of settings.json. loadSettings ignores a file it can't read,
// and that silently drops the user's deny rules, so startup warns about it.
export function settingsProblems(text: string): string[] {
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return ["settings.json isn't valid JSON, so orbit is using its defaults and your permission rules are off"];
  }
  if (!isObject(settings)) return ["settings.json must be a JSON object"];
  const problems = Object.entries(settings).flatMap(([key, value]) => checkSetting(key, value) ?? []);
  if (isObject(settings.permission)) problems.push(...ruleProblems(settings.permission));
  return problems;
}

// The problems with the file on disk, as warnings for startup.
export function settingsWarnings() {
  if (!existsSync(paths.settings)) return [];
  return settingsProblems(readFileSync(paths.settings, "utf8")).map(
    (problem) => `${problem}. Fix it with orbit config edit.`,
  );
}
