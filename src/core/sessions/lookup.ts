import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "../host";
import type { SessionMeta } from "./session-index";

// Where each session's file lives, and which sessions an id or a name points at.

// The real path of a folder, so a symlink or /var vs /private/var maps to one project.
export function realFolder(cwd: string) {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

// Folder name for a project: its real path with separators replaced.
export const projectKey = (cwd: string) =>
  realFolder(cwd)
    .replace(/[/\\:]/g, "-")
    .replace(/^-+/, "") || "root";

export const sessionFile = (core: Core, meta: { id: string; cwd: string }) =>
  join(core.paths.sessions, projectKey(meta.cwd), `${meta.id}.jsonl`);

// Every session file, or only this folder's. Unlike the index, it sees sessions that were never indexed.
export function sessionFiles(core: Core, cwd?: string) {
  const root = core.paths.sessions;
  if (!existsSync(root)) return [];
  const folders = cwd ? [projectKey(cwd)] : readdirSync(root);
  return folders.flatMap((folder) => {
    const dir = join(root, folder);
    try {
      return readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => join(dir, name));
    } catch {
      return [];
    }
  });
}

// The newest session for a folder, read from the folder's directory so it works without the index.
export function latestSessionFile(core: Core, cwd: string): string | null {
  return sessionFiles(core, cwd).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

const onDisk = (core: Core) => (meta: SessionMeta) => existsSync(sessionFile(core, meta));

// Every session saved, newest first. With a query, only sessions whose folder, title, name or
// prompts match it.
export const listSessions = (core: Core, query = "") => core.sessionIndex.sessions(query).filter(onDisk(core));

// Sessions with this name, in any folder. Case doesn't matter.
const sessionsNamed = (core: Core, name: string) => core.sessionIndex.named(name).filter(onDisk(core));

const VALID_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

export const nameFormatProblem = (name: string) =>
  VALID_NAME.test(name) ? null : "A session name uses letters, digits, ., _ and -, up to 64 characters.";

// The session with this name in this folder. Other folders never match.
export const sessionNamedIn = (core: Core, cwd: string, name: string) =>
  sessionsNamed(core, name).find((meta) => meta.cwd === cwd) ?? null;

// Why a session in this folder can't take this name, or null when it can.
export function nameProblem(core: Core, cwd: string, name: string, self?: string) {
  const format = nameFormatProblem(name);
  if (format) return format;
  if (!sessionsNamed(core, name).some((meta) => meta.cwd === cwd && meta.id !== self)) return null;
  return `A session named ${name} already exists here. Resume it with clue -r ${name}.`;
}

// The sessions an id or name points at: an exact id, then a name, here before elsewhere,
// then an id prefix. More than one result means the name is used in several other folders.
export function resolveSession(core: Core, reference: string, cwd: string) {
  const all = listSessions(core);
  const exact = all.find((meta) => meta.id === reference);
  if (exact) return [exact];
  const named = sessionsNamed(core, reference);
  const here = named.filter((meta) => meta.cwd === cwd);
  if (here.length) return here;
  if (named.length) return named;
  return all.filter((meta) => meta.id.startsWith(reference)).slice(0, 1);
}
