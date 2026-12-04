import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContext, prefetchGitStatus } from "../src/core/agent/context";

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-context-")));
  Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir });
  return dir;
}

const context = (cwd: string, prefetched: Parameters<typeof buildContext>[5]) =>
  buildContext(cwd, join(cwd, "no-agents.md"), [], [], new Set(), prefetched);

test("the first context takes a fresh prefetched git status", async () => {
  const cwd = repo();
  const text = await context(cwd, { at: Date.now(), status: Promise.resolve("## prefetched") });
  expect(text).toContain("git:\n## prefetched");
});

test("a stale prefetched git status is ignored, and git status runs again", async () => {
  const cwd = repo();
  const text = await context(cwd, { at: Date.now() - 120_000, status: Promise.resolve("## stale") });
  expect(text).not.toContain("## stale");
  expect(text).toContain("## No commits yet on main");
});

test("prefetching outside a repository starts nothing", () => {
  expect(prefetchGitStatus(realpathSync(mkdtempSync(join(tmpdir(), "orbit-context-"))))).toBeNull();
});
