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
  return found;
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
  expect(crossings()).toEqual([]);
});

// The app is one host of the core, so it uses only what the index exports, as other hosts do.
test("the app reaches the core only through its index", () => {
  const SRC = join(ROOT, "src");
  const found: string[] = [];
  for (const path of new Glob("**/*.ts").scanSync({ cwd: SRC })) {
    const file = join(SRC, path);
    if (file.startsWith(`${CORE}/`)) continue;
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      if (target.startsWith(`${CORE}/`)) found.push(`${relative(ROOT, file)} -> ${relative(ROOT, target)}`);
    }
  }
  expect(found).toEqual([]);
});

// Each provider's API lives in its folder under src/core/providers. Only that folder imports the
// API's SDK, and only the registry imports from the folder, so the rest of orbit sees orbit's types.
const PROVIDERS = join(CORE, "providers");
// OpenAI's and Google's providers use fetch, with no SDK.
const PROVIDER_SDKS: Record<string, string[]> = { anthropic: ["@anthropic-ai/sdk"], openai: [], google: [] };

function providerCrossings() {
  const found: string[] = [];
  for (const dir of ["src", "benchmarks"]) {
    for (const path of new Glob("**/*.ts").scanSync({ cwd: join(ROOT, dir) })) {
      const file = join(ROOT, dir, path);
      for (const [, specifier] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        for (const [provider, sdks] of Object.entries(PROVIDER_SDKS)) {
          const folder = join(PROVIDERS, provider);
          if (file.startsWith(`${folder}/`)) continue;
          const sdk = sdks.some((name) => specifier === name || specifier.startsWith(`${name}/`));
          const target = specifier.startsWith(".") ? resolve(dirname(file), specifier) : "";
          const intoFolder = target === folder || target.startsWith(`${folder}/`);
          if (sdk || (intoFolder && file !== join(PROVIDERS, "registry.ts")))
            found.push(`${relative(ROOT, file)} -> ${specifier}`);
        }
      }
    }
  }
  return found;
}

test("only a provider's folder uses its SDK, and only the registry imports the folder", () => {
  expect(providerCrossings()).toEqual([]);
});
