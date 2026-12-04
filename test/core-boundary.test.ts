import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Glob } from "bun";

// The core is a module other programs import, so it may only reach outside src/core for
// runtime and npm packages, the prompt files it sends, and package.json for the version.

const ROOT = join(import.meta.dir, "..");
const CORE = join(ROOT, "src", "core");
// Every way a file names another: static, type-only, side-effect and dynamic imports, and re-exports.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;
const ALLOWED = [/^prompts\/[^/]+$/, /^package\.json$/];

// Imports that still cross the boundary, as "file -> target", relative to the repository.
// Each one goes as the core takes over its part. The list must end empty.
const KNOWN = [
  "src/core/agent/context.ts -> src/config",
  "src/core/agent/loop.ts -> src/config",
  "src/core/mcp/config.ts -> src/config",
  "src/core/mcp/manager.ts -> src/config",
  "src/core/permissions/permissions.ts -> src/config",
  "src/core/providers/anthropic.ts -> src/auth",
  "src/core/providers/anthropic.ts -> src/config",
  "src/core/sessions/lookup.ts -> src/config",
  "src/core/sessions/session-index.ts -> src/config",
  "src/core/sessions/session.ts -> src/config",
  "src/core/tools/misc.ts -> src/config",
  "src/core/tools/shell.ts -> src/config",
  "src/core/tools/skills.ts -> src/config",
];

function crossings() {
  const found: string[] = [];
  for (const path of new Glob("**/*.ts").scanSync({ cwd: CORE })) {
    const file = join(CORE, path);
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      if (target.startsWith(`${CORE}/`)) continue;
      const fromRoot = relative(ROOT, target);
      if (ALLOWED.some((pattern) => pattern.test(fromRoot))) continue;
      found.push(`${relative(ROOT, file)} -> ${fromRoot}`);
    }
  }
  return found.sort();
}

test("the boundary check sees every form of import", () => {
  const text = `import a from "./a";
import type { B } from "./b";
import "./c";
export { d } from "./d";
const e = await import("./e");`;
  expect([...text.matchAll(SPECIFIER)].map((match) => match[1])).toEqual(["./a", "./b", "./c", "./d", "./e"]);
});

test("the core imports nothing from outside src/core", () => {
  expect(crossings()).toEqual([...KNOWN].sort());
});
