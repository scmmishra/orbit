import { Database } from "bun:sqlite";
import { paths } from "../../config";
import { ensureDir } from "../fs";

// The session index: one SQLite database, with full-text search over prompts. Transcripts stay
// in JSONL, and the index only points at them. It can list a session whose file is gone.

export type SessionMeta = {
  id: string;
  cwd: string;
  name: string | null;
  title: string;
  updated: number;
  prompts: number;
};

let database: Database | null = null;

function db() {
  if (database) return database;
  ensureDir(paths.sessions);
  database = new Database(paths.sessionIndex, { create: true });
  database.run("PRAGMA journal_mode = WAL");
  database.run("PRAGMA busy_timeout = 2000");
  database.run(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL, prompts INTEGER NOT NULL, name TEXT)`);
  // An index from before names has no such column. Adding it to a newer one fails, harmlessly.
  try {
    database.run("ALTER TABLE sessions ADD COLUMN name TEXT");
  } catch {}
  database.run("CREATE VIRTUAL TABLE IF NOT EXISTS prompts USING fts5(session_id UNINDEXED, text)");
  return database;
}

export function indexSession(meta: SessionMeta & { prompt: string }) {
  try {
    const index = db();
    index
      .query(
        "INSERT INTO sessions (id, cwd, title, updated, prompts, name) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated = excluded.updated, prompts = excluded.prompts, name = excluded.name",
      )
      .run(meta.id, meta.cwd, meta.title, meta.updated, meta.prompts, meta.name);
    if (meta.prompt) index.query("INSERT INTO prompts (session_id, text) VALUES (?, ?)").run(meta.id, meta.prompt);
  } catch {
    // The index is a convenience. A locked or broken index never blocks a session.
  }
}

const META = "id, cwd, name, title, updated, prompts";

// Every indexed session, newest first. With a query, only sessions whose folder, title, name or
// prompts match it.
export function indexedSessions(query = ""): SessionMeta[] {
  try {
    const words = query.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0)
      return db().query(`SELECT ${META} FROM sessions ORDER BY updated DESC`).all() as SessionMeta[];
    const match = words.map((word) => `"${word.replace(/"/g, "")}"*`).join(" ");
    const like = `%${query.trim()}%`;
    return db()
      .query(
        `SELECT ${META} FROM sessions
         WHERE cwd LIKE ?1 OR title LIKE ?1 OR name LIKE ?1 OR id IN (SELECT session_id FROM prompts WHERE prompts MATCH ?2)
         ORDER BY updated DESC`,
      )
      .all(like, match) as SessionMeta[];
  } catch {
    return [];
  }
}

// Indexed sessions with this name, in any folder. Case doesn't matter.
export function indexedSessionsNamed(name: string): SessionMeta[] {
  try {
    return db().query(`SELECT ${META} FROM sessions WHERE name = ?1 COLLATE NOCASE`).all(name) as SessionMeta[];
  } catch {
    return [];
  }
}
