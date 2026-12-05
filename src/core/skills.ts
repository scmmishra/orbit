import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Core } from "./host";

// Skills are folders with a SKILL.md. The context lists them with their folders, and the model reads one.

export type Skill = { name: string; description: string; dir: string };

// The project's folders and the host's, then the folders other agents share. The user owns
// ~/.claude and ~/.agents, so they stay in the real home folder whatever the host's home is.
const skillDirs = (core: Core, cwd: string) => [
  join(cwd, ".orbit", "skills"),
  core.paths.skills,
  join(cwd, ".claude", "skills"),
  join(homedir(), ".claude", "skills"),
  join(cwd, ".agents", "skills"),
  join(homedir(), ".agents", "skills"),
];

function frontmatter(text: string): Record<string, string> {
  const match = text.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  try {
    const parsed = Bun.YAML.parse(match[1]) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed ?? {}).map(([key, value]) => [key, String(value)]));
  } catch {
    return {};
  }
}

// Skills from every known folder. The first folder that defines a name wins.
export function discoverSkills(core: Core, cwd: string): Skill[] {
  const found = new Map<string, Skill>();
  for (const root of skillDirs(core, cwd)) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      const dir = join(root, entry);
      const file = join(dir, "SKILL.md");
      if (!existsSync(file)) continue;
      const fields = frontmatter(readFileSync(file, "utf8"));
      const name = fields.name || entry;
      if (found.has(name)) continue;
      found.set(name, { name, description: (fields.description || "No description.").slice(0, 300), dir });
    }
  }
  return [...found.values()];
}
