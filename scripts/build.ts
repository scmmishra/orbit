// Builds orbit as one native executable per platform.
//   bun scripts/build.ts            this machine only
//   bun scripts/build.ts --all      macOS and Linux, arm64 and x64
//   bun scripts/build.ts --aot      this machine only, compiled to machine code (Bun canary)
// Startup flags: bytecode (no parsing at launch), a profile of which functions
// a launch uses (read first), and a lazy JIT until the first paint. An AOT build
// needs none of them, because nothing is parsed or compiled at launch.

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const PROFILE = join(DIST, "launch.order");
const ALL = ["bun-darwin-arm64", "bun-darwin-x64", "bun-linux-arm64", "bun-linux-x64"];
const native = `bun-${process.platform}-${process.arch}`;
const targets = process.argv.includes("--all") ? ALL : [native];
// `orbit upgrade` refuses anything but a release, so it never replaces a local build.
const channel = process.argv.includes("--all") ? "release" : "local";

mkdirSync(DIST, { recursive: true });

// `bun compile` is only in Bun canary for now. The AOT workflow runs this on each platform.
if (process.argv.includes("--aot")) {
  if (process.argv.includes("--all")) {
    console.error("--aot builds for this machine only.");
    process.exit(1);
  }
  const outfile = join(DIST, "orbit");
  const proc = Bun.spawnSync(
    [
      process.execPath,
      "compile",
      join(ROOT, "src/main.ts"),
      "--minify",
      `--define=BUILD_CHANNEL=${JSON.stringify(channel)}`,
      // A project's .env or bunfig.toml must never configure orbit itself.
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      outfile,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (proc.exitCode !== 0) {
    console.error(`bun compile failed. AOT builds need Bun canary (this is ${Bun.version}).`);
    process.exit(proc.exitCode ?? 1);
  }
  console.log(`built ${outfile} (AOT)`);
  process.exit(0);
}

async function build(target: string, outfile: string, bytecodeOrder: string | false) {
  const result = await Bun.build({
    entrypoints: [join(ROOT, "src/main.ts")],
    minify: true,
    bytecode: true,
    define: { BUILD_CHANNEL: JSON.stringify(channel) },
    compile: {
      target: target as never,
      outfile,
      bytecodeOrder,
      jitPolicy: 8,
      // A project's .env or bunfig.toml must never configure orbit itself.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

// Records which functions one launch uses, in a PTY, as a user would start orbit.
async function recordProfile(binary: string) {
  const terminal = new Bun.Terminal({ cols: 100, rows: 30, data() {} });
  const proc = Bun.spawn([binary], {
    env: {
      ...process.env,
      ORBIT_BENCH_READY: "1",
      BUN_BYTECODE_ORDER_OUT: PROFILE,
      ORBIT_HOME: join(DIST, ".profile-home"),
    },
    terminal,
  });
  await proc.exited;
  terminal.close();
}

const nativeOut = join(DIST, "orbit");
await build(native, nativeOut, false);
await recordProfile(nativeOut);
const profile = existsSync(PROFILE) ? PROFILE : false;

for (const target of targets) {
  // Release builds are named by platform; a local build is just dist/orbit.
  const outfile = targets.length === 1 ? nativeOut : join(DIST, `orbit-${target.replace("bun-", "")}`);
  await build(target, outfile, profile);
  console.log(`built ${outfile}${profile ? " (with launch profile)" : ""}`);
}
