import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { projectKey } from "../src/core/sessions/lookup";
import { statusReport, type ProgramStatus } from "../src/ui/status";
import { brokenToolInputs, compactions, compactionStop, requests, startMockApi, usage } from "./mock-api";

// A 1×1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const ENTER = "\r";
const TAB = "\t";
const UP = "\x1b[A";
const CTRL_C = "\x03";
const CTRL_D = "\x04";
const CTRL_V = "\x16";
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

let stop = async () => {};
afterEach(() => stop());

async function startOrbit(
  options: { delay?: number; env?: Record<string, string>; args?: string[]; cwd?: string; home?: string } = {},
) {
  requests.length = 0;
  const server = startMockApi(0, options.delay ?? 0);
  const cwd = options.cwd ?? realpathSync(mkdtempSync(join(tmpdir(), "orbit-composer-")));
  let output = "";
  const decoder = new TextDecoder();
  const terminal = new Bun.Terminal({
    cols: 120,
    rows: 40,
    data: (_terminal, data) => (output += decoder.decode(data, { stream: true })),
  });
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/main.ts"), ...(options.args ?? [])], {
    cwd,
    env: {
      ...process.env,
      SHELL: "/bin/sh",
      ORBIT_HOME: options.home ?? mkdtempSync(join(tmpdir(), "orbit-composer-home-")),
      ANTHROPIC_BASE_URL: server.url.origin,
      ANTHROPIC_API_KEY: "sk-ant-test",
      ...options.env,
    },
    terminal,
  });
  stop = async () => {
    terminal.write(CTRL_D);
    await Promise.race([proc.exited, Bun.sleep(500)]);
    proc.kill();
    terminal.close();
    server.stop(true);
    stop = async () => {};
  };
  const waitFor = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + 8000;
    while (!check() && Date.now() < deadline) await Bun.sleep(10);
    if (!check()) throw new Error(`timed out waiting for ${label}\n${Bun.stripANSI(output).slice(-600)}`);
  };
  const reports = (status: ProgramStatus) => output.split(statusReport(status)).length - 1;
  const orbit = {
    cwd,
    screen: () => Bun.stripANSI(output),
    raw: () => output,
    exited: () => Promise.race([proc.exited, Bun.sleep(3000)]),
    hangUp: () => proc.kill("SIGHUP"),
    type: async (text: string) => {
      terminal.write(text);
      await Bun.sleep(40);
    },
    seen: (text: string) => waitFor(() => Bun.stripANSI(output).includes(text), `"${text}" on screen`),
    turns: (count: number) => waitFor(() => reports("done") >= count, `${count} finished turns`),
    working: () => waitFor(() => reports("working") >= 1, "a turn to start"),
    sent: (text: string) =>
      waitFor(
        () => requests.some((request) => JSON.stringify(request.messages).includes(text)),
        `a request with "${text}"`,
      ),
    wasSent: (text: string) => requests.some((request) => JSON.stringify(request.messages).includes(text)),
  };
  await waitFor(() => reports("idle") >= 1, "the prompt");
  return orbit;
}

// The user message that carries a prompt, as content blocks.
const promptBlocks = (text: string) => {
  for (const request of requests) {
    for (const message of request.messages as { role: string; content: any }[]) {
      if (
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((block: any) => block.type === "text" && block.text.includes(text))
      )
        return message.content;
    }
  }
  return [];
};
const imagesIn = (blocks: any[]) => blocks.filter((block) => block.type === "image");

test("a pasted image path becomes a placeholder and is sent as an image", async () => {
  const orbit = await startOrbit();
  const file = join(orbit.cwd, "shot.png");
  writeFileSync(file, PNG);
  await orbit.type(paste(file));
  await orbit.seen("[Image #1]");
  await orbit.type(" describe it");
  await orbit.type(ENTER);
  await orbit.turns(1);
  const blocks = promptBlocks("[Image #1] describe it");
  expect(imagesIn(blocks)).toEqual([
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
  ]);
}, 25_000);

test("a path with escaped spaces, as a dragged file arrives, attaches", async () => {
  const orbit = await startOrbit();
  writeFileSync(join(orbit.cwd, "my shot.png"), PNG);
  await orbit.type(paste(join(orbit.cwd, "my\\ shot.png")));
  await orbit.seen("[Image #1]");
}, 25_000);

test("a macOS screenshot, with its narrow space before PM, attaches", async () => {
  const orbit = await startOrbit();
  const name = "Screenshot 2026-05-01 at 10.23.45\u202fPM.png";
  writeFileSync(join(orbit.cwd, name), PNG);
  await orbit.type(paste(join(orbit.cwd, name).replaceAll(" ", "\\ ")));
  await orbit.seen("[Image #1]");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("PM.png")).toBe(false);
}, 25_000);

test("a paste split over two reads still becomes one placeholder, without the path", async () => {
  const orbit = await startOrbit();
  const file = join(orbit.cwd, "shot.png");
  writeFileSync(file, PNG);
  await orbit.type("\x1b[200~");
  await orbit.type(`${file}\x1b[201~`);
  await orbit.seen("[Image #1]");
  await orbit.type(` x${ENTER}`);
  await orbit.turns(1);
  expect(imagesIn(promptBlocks("[Image #1] x"))).toHaveLength(1);
  expect(orbit.wasSent(file)).toBe(false);
}, 25_000);

test("a pasted path to a missing image stays as text", async () => {
  const orbit = await startOrbit();
  await orbit.type(paste("/tmp/orbit-no-such-image.png"));
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("/tmp/orbit-no-such-image.png")).toBe(true);
  expect(orbit.wasSent('"type":"image"')).toBe(false);
}, 25_000);

test("a pasted path to any other file stays as text", async () => {
  const orbit = await startOrbit();
  const file = join(orbit.cwd, "notes.txt");
  writeFileSync(file, "hello");
  await orbit.type(paste(file));
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent(file)).toBe(true);
  expect(orbit.wasSent('"type":"image"')).toBe(false);
}, 25_000);

test("a resumed-style prompt with no image keeps a plain string", async () => {
  const orbit = await startOrbit();
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.type("second");
  await orbit.type(ENTER);
  await orbit.turns(2);
  const last = requests
    .at(-1)!
    .messages.filter((message) => message.role === "user" && typeof message.content === "string");
  expect(last.map((message) => message.content)).toContain("second");
}, 25_000);

test("enter right after a paste sends the pasted text", async () => {
  const orbit = await startOrbit();
  await orbit.type(paste("/tmp/orbit-no-such-image.png") + ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("/tmp/orbit-no-such-image.png")).toBe(true);
}, 25_000);

test("enter right after pasting an image sends the image", async () => {
  const orbit = await startOrbit();
  const file = join(orbit.cwd, "shot.png");
  writeFileSync(file, PNG);
  await orbit.type(paste(file) + ENTER);
  await orbit.turns(1);
  expect(imagesIn(promptBlocks("[Image #1]"))).toHaveLength(1);
}, 25_000);

// The clipboard image comes from a fixture file, or a missing one when there's none.
// A fake pbpaste prints `text`, so the test machine's clipboard stays out of it.
function fakeClipboard(image: boolean, text = "") {
  const bin = mkdtempSync(join(tmpdir(), "orbit-fake-bin-"));
  const png = join(bin, "fixture.png");
  if (image) writeFileSync(png, PNG);
  writeFileSync(join(bin, "pbpaste"), `#!/bin/sh\nprintf '%s' '${text}'\n`);
  chmodSync(join(bin, "pbpaste"), 0o755);
  return { PATH: `${bin}:${process.env.PATH}`, ORBIT_TEST_CLIPBOARD_IMAGE: png };
}

// Over SSH, or off macOS, /copy asks the terminal to set the clipboard with OSC 52.
test("/copy over SSH sends the reply to the terminal's clipboard, and explains it once", async () => {
  const orbit = await startOrbit({ env: { SSH_CONNECTION: "10.0.0.2 51000 10.0.0.1 22" } });
  await orbit.type(`/copy${ENTER}`);
  await orbit.seen("There's no reply to copy yet.");
  await orbit.type("what is this package?");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.type(`/copy${ENTER}`);
  await orbit.seen("Copied the last reply");
  const copied = orbit.raw().match(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x1b\\/);
  expect(copied).not.toBeNull();
  expect(Buffer.from(copied![1], "base64").toString()).toContain("The package is called **orbit**");
  expect(orbit.screen().split("allow clipboard access").length - 1).toBe(1);
  await orbit.type(`/copy${ENTER}`);
  const count = (text: string) => orbit.raw().split(text).length - 1;
  for (let wait = 0; count("Copied the last reply") < 2 && wait < 800; wait++) await Bun.sleep(10);
  expect(count("\x1b]52;c;")).toBe(2);
  expect(orbit.screen().split("allow clipboard access").length - 1).toBe(1);
}, 25_000);

test("an edit's path links to the file, live and after a resume", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-composer-home-"));
  const link = (cwd: string) => `\x1b]8;;file://${hostname()}${encodeURI(join(cwd, "note.txt"))}\x1b\\`;
  const orbit = await startOrbit({ home });
  await orbit.type("create the note");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.raw()).toContain(link(orbit.cwd));
  await stop();
  const resumed = await startOrbit({ home, cwd: orbit.cwd, args: ["-c"] });
  await resumed.seen("note.txt");
  expect(resumed.raw()).toContain(link(orbit.cwd));
}, 25_000);

const macOnly = test.if(process.platform === "darwin");

macOnly.each([
  ["ctrl+v", CTRL_V],
  ["an empty paste", paste("")],
  ["/paste", `/paste${ENTER}`],
])(
  "%s attaches the image on the clipboard",
  async (_name, keys) => {
    const orbit = await startOrbit({ env: fakeClipboard(true) });
    await orbit.type(keys);
    await orbit.seen("[Image #1]");
    await orbit.type(" what is this");
    await orbit.type(ENTER);
    await orbit.turns(1);
    expect(imagesIn(promptBlocks("what is this"))).toHaveLength(1);
  },
  25_000,
);

macOnly(
  "keys typed while the clipboard is read stay in order, and enter waits for the image",
  async () => {
    const orbit = await startOrbit({ env: fakeClipboard(true) });
    await orbit.type(`${CTRL_V}what is this${ENTER}`);
    await orbit.turns(1);
    expect(imagesIn(promptBlocks("[Image #1]what is this"))).toHaveLength(1);
  },
  25_000,
);

macOnly.each([
  ["ctrl+v", CTRL_V],
  ["/paste", `/paste${ENTER}`],
])(
  "%s pastes the clipboard's text when it holds no image",
  async (_name, keys) => {
    const orbit = await startOrbit({ env: fakeClipboard(false, "copied words") });
    await orbit.type(keys);
    await orbit.type(ENTER);
    await orbit.turns(1);
    expect(JSON.stringify(promptBlocks("copied words"))).toContain("copied words");
  },
  25_000,
);

macOnly(
  "a paste of only spaces keeps them when the clipboard has no image",
  async () => {
    const orbit = await startOrbit({ env: fakeClipboard(false, "should not appear") });
    await orbit.type(`a${paste("   ")}b${ENTER}`);
    await orbit.turns(1);
    const blocks = JSON.stringify(promptBlocks("a   b"));
    expect(blocks).toContain("a   b");
    expect(blocks).not.toContain("should not appear");
  },
  25_000,
);

macOnly(
  "orbit says so when the clipboard is empty",
  async () => {
    const orbit = await startOrbit({ env: fakeClipboard(false) });
    await orbit.type(CTRL_V);
    await orbit.seen("The clipboard is empty.");
  },
  25_000,
);

test("tab queues the typed message, and it sends when the turn ends", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("second message");
  await orbit.type(TAB);
  await orbit.seen("Queued: second message");
  expect(orbit.wasSent("second message")).toBe(false);
  await orbit.turns(2);
  expect(orbit.wasSent("second message")).toBe(true);
}, 25_000);

// The user message that carries the tool results a steering message rode along with.
const steeredBlocks = (text: string): any[] =>
  requests
    .flatMap((request) => request.messages as { role: string; content: any }[])
    .find(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((block: any) => block.type === "tool_result") &&
        message.content.some((block: any) => block.type === "text" && block.text.includes(text)),
    )?.content ?? [];

test("enter during a run steers: the message reaches Claude after the next tool results", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("change course");
  await orbit.type(ENTER);
  await orbit.seen("Steering: change course");
  await orbit.turns(1);
  // The results, then the steer, then the kernel's note with the meter.
  const blocks = steeredBlocks("change course");
  expect(blocks.map((block) => block.type)).toEqual(["tool_result", "text", "text"]);
  expect(blocks[1].text).toBe("change course");
  expect(blocks[2].text).toStartWith("<orb>");
  await Bun.sleep(300);
  expect(requests.some((request) => JSON.stringify(request.messages).includes('"content":"change course"'))).toBe(
    false,
  );
}, 25_000);

test("a second message sent right after the first steers it, and never starts a second turn", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type(`first${ENTER}second${ENTER}`);
  await orbit.turns(1);
  expect(steeredBlocks("second")).toHaveLength(3);
  await Bun.sleep(300);
  // One request for the prompt, one for the tool results that carried the steer.
  expect(requests).toHaveLength(2);
}, 25_000);

test("more text while a steer waits adds to it", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type(`one${ENTER}`);
  await orbit.type(`two${ENTER}`);
  await orbit.seen("Steering: one two");
  await orbit.turns(1);
  expect(steeredBlocks("one\n\ntwo")).toHaveLength(3);
}, 25_000);

test("a steer that finds no more tool calls starts the next turn", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  const deadline = Date.now() + 8000;
  while (requests.length < 2 && Date.now() < deadline) await Bun.sleep(10);
  await orbit.type(`late steer${ENTER}`);
  await orbit.turns(2);
  expect(steeredBlocks("late steer")).toEqual([]);
  expect(orbit.wasSent("late steer")).toBe(true);
}, 25_000);

test("a command typed during a run queues, because it can't steer", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type(`/usage${ENTER}`);
  await orbit.seen("Queued: /usage");
}, 25_000);

test("up takes back the steering message first, then the queued one", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type(`later${TAB}`);
  await orbit.type(`steer${ENTER}`);
  await orbit.seen("Steering: steer");
  await orbit.type(UP);
  await orbit.turns(2);
  expect(orbit.wasSent("later")).toBe(true);
  expect(orbit.wasSent("steer")).toBe(false);
}, 25_000);

test("an interrupt returns the steering message to the editor instead of sending it", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type(`wait${ENTER}`);
  await orbit.seen("Steering: wait");
  await orbit.type(CTRL_C);
  await Bun.sleep(400);
  expect(orbit.wasSent("wait")).toBe(false);
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("wait")).toBe(true);
}, 25_000);

test("only one message can be queued", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("second");
  await orbit.type(TAB);
  await orbit.seen("Queued: second");
  await orbit.type("third");
  await orbit.type(TAB);
  await orbit.seen("One message is already queued");
  await orbit.turns(2);
  expect(orbit.wasSent("second")).toBe(true);
  expect(orbit.wasSent("third")).toBe(false);
  await orbit.type(ENTER);
  await orbit.turns(3);
  expect(orbit.wasSent("third")).toBe(true);
}, 25_000);

test("up takes the queued message back to edit it, and it no longer sends by itself", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("second");
  await orbit.type(TAB);
  await orbit.seen("Queued: second");
  await orbit.type(UP);
  await orbit.type(" edited");
  await orbit.seen("second edited");
  await orbit.turns(1);
  await Bun.sleep(300);
  expect(orbit.wasSent("second")).toBe(false);
  await orbit.type(ENTER);
  await orbit.turns(2);
  expect(orbit.wasSent("second edited")).toBe(true);
}, 25_000);

test("up in front of a draft keeps both", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("second");
  await orbit.type(TAB);
  await orbit.seen("Queued: second");
  await orbit.type("draft");
  await orbit.type(UP);
  await orbit.turns(1);
  await orbit.type(ENTER);
  await orbit.turns(2);
  expect(orbit.wasSent("second\\ndraft")).toBe(true);
}, 25_000);

test("an interrupt returns the queued message to the editor instead of sending it", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("second");
  await orbit.type(TAB);
  await orbit.seen("Queued: second");
  await orbit.type(CTRL_C);
  await Bun.sleep(400);
  expect(orbit.wasSent("second")).toBe(false);
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("second")).toBe(true);
}, 25_000);

test("a queued message keeps its image", async () => {
  const orbit = await startOrbit({ delay: 30 });
  const file = join(orbit.cwd, "shot.png");
  writeFileSync(file, PNG);
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type(paste(file));
  await orbit.seen("[Image #1]");
  await orbit.type(" later");
  await orbit.type(TAB);
  await orbit.seen("Queued: [Image #1] later");
  await orbit.turns(2);
  expect(imagesIn(promptBlocks("[Image #1] later"))).toHaveLength(1);
}, 25_000);

test("nothing typed means tab queues nothing", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type(TAB);
  await orbit.turns(1);
  await Bun.sleep(200);
  expect(orbit.screen()).not.toContain("Queued:");
  expect(existsSync(orbit.cwd)).toBe(true);
}, 25_000);

test("/rename names the session, and the exit hint uses the name", async () => {
  const orbit = await startOrbit();
  await orbit.type(`/rename auth-fix${ENTER}`);
  await orbit.seen("Session is now auth-fix.");
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.type(CTRL_D);
  await orbit.seen("Resume this session with: orbit -r auth-fix");
}, 25_000);

test("/rename with no name shows the current one", async () => {
  const orbit = await startOrbit();
  await orbit.type(`/rename${ENTER}`);
  await orbit.seen("This session has no name.");
  await orbit.type(`/rename auth-fix${ENTER}`);
  await orbit.seen("Session is now auth-fix.");
  await orbit.type(`/rename${ENTER}`);
  await orbit.seen("This session is auth-fix.");
}, 25_000);

test("/rename refuses a bad name and keeps the current one", async () => {
  const orbit = await startOrbit();
  await orbit.type(`/rename good-name${ENTER}`);
  await orbit.seen("Session is now good-name.");
  await orbit.type(`/rename not valid${ENTER}`);
  await orbit.seen("A session name");
  await orbit.type(`/rename${ENTER}`);
  await orbit.seen("This session is good-name.");
}, 25_000);

test("/new clears the name", async () => {
  const orbit = await startOrbit();
  await orbit.type(`/rename first-name${ENTER}`);
  await orbit.seen("Session is now first-name.");
  await orbit.type(`/new${ENTER}`);
  await orbit.seen("New session.");
  await orbit.type(`/rename${ENTER}`);
  await orbit.seen("This session has no name.");
}, 25_000);

const scratch = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), name)));
const orbitFirstRun = (cwd: string, home: string, prompt: string) =>
  startOrbit({ cwd, home, args: ["--name", "thread-1", prompt] });

test("a prompt on the command line runs as the first turn", async () => {
  const orbit = await startOrbit({ args: ["summarise this"] });
  await orbit.turns(1);
  expect(orbit.wasSent("summarise this")).toBe(true);
}, 25_000);

test("-c with a prompt runs it in the resumed session", async () => {
  const [cwd, home] = [scratch("orbit-c-"), scratch("orbit-c-home-")];
  const first = await startOrbit({ cwd, home, args: ["first prompt"] });
  await first.turns(1);
  await stop();
  const second = await startOrbit({ cwd, home, args: ["-c", "second prompt"] });
  await second.turns(1);
  expect(second.wasSent("first prompt")).toBe(true);
  expect(second.wasSent("second prompt")).toBe(true);
}, 25_000);

test("--name creates the session and runs the prompt, then resumes it without running the prompt again", async () => {
  const [cwd, home] = [scratch("orbit-open-"), scratch("orbit-open-home-")];
  const first = await orbitFirstRun(cwd, home, "read the thread");
  await first.turns(1);
  expect(first.wasSent("read the thread")).toBe(true);
  await stop();

  const second = await orbitFirstRun(cwd, home, "read the thread");
  await second.seen("session thread-1 · 1 prompt");
  await second.seen("Resumed thread-1. Your prompt was not sent.");
  await Bun.sleep(300);
  expect(requests.filter((request) => request.max_tokens !== 0)).toEqual([]);
}, 25_000);

test("--name without a prompt resumes quietly", async () => {
  const [cwd, home] = [scratch("orbit-quiet-"), scratch("orbit-quiet-home-")];
  const first = await orbitFirstRun(cwd, home, "read the thread");
  await first.turns(1);
  await stop();
  const second = await startOrbit({ cwd, home, args: ["--name", "THREAD-1"] });
  await second.seen("session thread-1 · 1 prompt");
  expect(second.screen()).not.toContain("was not sent");
}, 25_000);

test("the same name in another folder creates a separate session", async () => {
  const home = scratch("orbit-other-home-");
  const first = await orbitFirstRun(scratch("orbit-other-a-"), home, "first folder");
  await first.turns(1);
  await stop();
  const second = await orbitFirstRun(scratch("orbit-other-b-"), home, "second folder");
  await second.turns(1);
  expect(second.wasSent("second folder")).toBe(true);
  expect(second.wasSent("first folder")).toBe(false);
  expect(second.screen()).not.toContain("Resumed thread-1");
}, 25_000);

test("/rename still refuses a name taken in this folder", async () => {
  const [cwd, home] = [scratch("orbit-taken-"), scratch("orbit-taken-home-")];
  const first = await orbitFirstRun(cwd, home, "read the thread");
  await first.turns(1);
  await stop();
  const second = await startOrbit({ cwd, home, args: ["another prompt"] });
  await second.turns(1);
  await second.type(`/rename thread-1${ENTER}`);
  await second.seen("A session named thread-1 already exists here.");
}, 25_000);

test("broken settings warn in the session", async () => {
  const home = scratch("orbit-broken-home-");
  writeFileSync(join(home, "settings.json"), "{ nope");
  const orbit = await startOrbit({ home });
  await orbit.seen("isn't valid JSON");
  await orbit.seen("orbit config edit");
}, 25_000);

test("good settings start without a warning", async () => {
  const home = scratch("orbit-good-home-");
  writeFileSync(join(home, "settings.json"), '{ "effort": "low" }');
  const orbit = await startOrbit({ home });
  await Bun.sleep(200);
  expect(orbit.screen()).not.toContain("orbit config edit");
}, 25_000);

function seedSession(home: string, cwd: string, prompts: number) {
  const dir = join(home, "sessions", projectKey(cwd));
  mkdirSync(dir, { recursive: true });
  const records: object[] = [{ t: "session", id: "seeded", cwd, created: 1, version: "0" }];
  for (let index = 0; index < prompts; index++) {
    records.push({ t: "message", message: { role: "user", content: `seeded prompt ${index}` } });
    records.push({ t: "message", message: { role: "assistant", content: [{ type: "text", text: "A reply." }] } });
  }
  writeFileSync(join(dir, "seeded.jsonl"), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
}

test("resume restores a session taller than the screen into the scrollback", async () => {
  const [cwd, home] = [scratch("orbit-tall-"), scratch("orbit-tall-home-")];
  seedSession(home, cwd, 60);
  const orbit = await startOrbit({ cwd, home, args: ["-c"] });
  await orbit.seen("seeded prompt 59");
  expect(orbit.screen()).toContain("seeded prompt 0");
  expect(orbit.screen()).not.toContain("earlier turns hidden");
}, 25_000);

test("shift+enter adds a new line, and enter sends both lines", async () => {
  const orbit = await startOrbit();
  await orbit.type("line one");
  await orbit.type("\x1b[13;2u");
  await orbit.type("line two");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("line one\\nline two")).toBe(true);
}, 25_000);

test("ctrl+c in its new form still interrupts a turn", async () => {
  const orbit = await startOrbit({ delay: 40 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("\x1b[99;5u");
  await orbit.seen("Interrupting");
}, 25_000);

test("orbit asks for key reports at startup, and hands the terminal back on exit", async () => {
  const orbit = await startOrbit();
  expect(orbit.raw()).toContain("\x1b[>1u");
  expect(orbit.raw()).toContain("\x1b[>4;2m");
  await orbit.type("\x1b[100;5u");
  await orbit.exited();
  expect(orbit.raw()).toContain("\x1b[<u");
  expect(orbit.raw()).toContain("\x1b[>4;0m");
}, 25_000);

test("a terminal already inside tmux gets no kitty request", async () => {
  const orbit = await startOrbit({ env: { TMUX: "/tmp/tmux-501/default,1,0" } });
  expect(orbit.raw()).not.toContain("\x1b[>1u");
  expect(orbit.raw()).toContain("\x1b[>4;2m");
}, 25_000);

test("@ picks a file in the real app, and the prompt carries its path", async () => {
  const cwd = scratch("orbit-mention-");
  writeFileSync(join(cwd, "notes.md"), "hello");
  writeFileSync(join(cwd, "other.ts"), "");
  const orbit = await startOrbit({ cwd });
  await orbit.type("read @not");
  await orbit.seen("notes.md");
  await orbit.type(ENTER);
  await orbit.type("please");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("read @notes.md please")).toBe(true);
}, 25_000);

test("the picker works while a turn runs, and takes up, tab and enter from the queue", async () => {
  const cwd = scratch("orbit-mention-run-");
  writeFileSync(join(cwd, "notes.md"), "hello");
  const orbit = await startOrbit({ cwd, delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("@not");
  await orbit.seen("notes.md");
  await orbit.type(TAB);
  await orbit.type("now");
  await orbit.type(TAB);
  await orbit.seen("Queued: @notes.md now");
  await orbit.turns(2);
  expect(orbit.wasSent("@notes.md now")).toBe(true);
}, 25_000);

test("escape in the picker during a turn closes the picker and doesn't interrupt", async () => {
  const cwd = scratch("orbit-mention-esc-");
  writeFileSync(join(cwd, "notes.md"), "hello");
  const orbit = await startOrbit({ cwd, delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("@not");
  await orbit.seen("notes.md");
  await orbit.type("\x1b");
  await orbit.turns(1);
  expect(orbit.screen()).not.toContain("Interrupting");
}, 25_000);

test("arrow keys move the picker selection in the real app", async () => {
  const cwd = scratch("orbit-mention-arrows-");
  for (const name of ["a.md", "b.md", "c.md", "d.md"]) writeFileSync(join(cwd, name), "");
  const orbit = await startOrbit({ cwd });
  await orbit.type("@");
  await orbit.seen("d.md");
  await orbit.type("\x1b[B");
  await orbit.type("\x1b[B");
  await orbit.type("\x1b[A");
  await orbit.type("\x1b[B");
  await orbit.type(ENTER);
  await orbit.type("go");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("@c.md go")).toBe(true);
}, 25_000);

test("arrow keys that report num lock move the picker selection", async () => {
  const cwd = scratch("orbit-mention-numlock-");
  for (const name of ["a.md", "b.md"]) writeFileSync(join(cwd, name), "");
  const orbit = await startOrbit({ cwd });
  await orbit.type("@");
  await orbit.seen("› a.md");
  await orbit.type("\x1b[1;129B");
  await orbit.seen("› b.md");
}, 25_000);

test("the selected row is marked on the screen, without relying on colour", async () => {
  const cwd = scratch("orbit-mention-mark-");
  for (const name of ["a.md", "b.md"]) writeFileSync(join(cwd, name), "");
  const orbit = await startOrbit({ cwd, env: { NO_COLOR: "1" } });
  await orbit.type("@");
  await orbit.seen("› a.md");
  await orbit.type("\x1b[B");
  await orbit.seen("› b.md");
}, 25_000);

const SHIFT_TAB = "\x1b[Z";

test("shift+tab cycles the permission mode and leaves the input alone", async () => {
  // The cycle ends on auto, where the turn's command runs with or without a sandbox.
  const orbit = await startOrbit({ args: ["--permission-mode", "auto"] });
  await orbit.type("draft");
  await orbit.type(SHIFT_TAB);
  await orbit.seen("full-access ·");
  await orbit.type(SHIFT_TAB);
  await orbit.seen("ask ·");
  await orbit.type(SHIFT_TAB);
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("draft")).toBe(true);
}, 25_000);

test("shift+tab works during a turn, and doesn't queue the draft", async () => {
  const orbit = await startOrbit({ args: ["--permission-mode", "ask"], delay: 30 });
  await orbit.type("first");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type("next");
  await orbit.type(SHIFT_TAB);
  await orbit.seen("auto ·");
  expect(orbit.screen()).not.toContain("Queued:");
}, 25_000);

test("shift+tab doesn't accept a pick in the file picker", async () => {
  const cwd = scratch("orbit-mention-shift-");
  writeFileSync(join(cwd, "notes.md"), "");
  const orbit = await startOrbit({ cwd, args: ["--permission-mode", "ask"] });
  await orbit.type("@not");
  await orbit.seen("› notes.md");
  await orbit.type(SHIFT_TAB);
  await orbit.type(ENTER);
  await orbit.type("go");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.wasSent("@notes.md go")).toBe(true);
}, 25_000);

test("/usage reports context and cost after a reply", async () => {
  const orbit = await startOrbit();
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.type("/usage");
  await orbit.type(ENTER);
  await orbit.seen("before compaction");
  await orbit.seen("across 1 prompt");
}, 25_000);

test("/undo removes what the turn wrote and leaves the conversation alone", async () => {
  const cwd = scratch("orbit-undo-");
  const orbit = await startOrbit({ cwd, args: ["--permission-mode", "full-access"] });
  const note = join(cwd, "note.txt");
  await orbit.type("create the note");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(existsSync(note)).toBe(true);
  await orbit.type("/undo");
  await orbit.type(ENTER);
  await orbit.seen("Deleted note.txt");
  expect(existsSync(note)).toBe(false);
  await orbit.type("next");
  await orbit.type(ENTER);
  await orbit.turns(2);
  const history = JSON.stringify((requests.at(-1) as { messages: unknown }).messages);
  expect(history).toContain("create the note");
  expect(history).not.toContain("/undo");
  expect(history).not.toContain("Deleted note.txt");
}, 25_000);

test("/compact sends the summary first, then the context again with the next prompt", async () => {
  const orbit = await startOrbit();
  await orbit.type("hello there");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.type("/compact");
  await orbit.type(ENTER);
  await orbit.seen("token summary");
  await orbit.type("next");
  await orbit.type(ENTER);
  await orbit.turns(2);
  const last = requests.at(-1) as { messages: { role: string; content: any }[] };
  expect(last.messages[0].content[0].text).toStartWith("<summary>\nSummary of the conversation.\n</summary>");
  expect(JSON.stringify(last.messages)).not.toContain("hello there");
  expect(JSON.stringify(last.messages[1])).toContain("<context>");
}, 25_000);

test("a summary that doesn't finish leaves the conversation as it was", async () => {
  const orbit = await startOrbit();
  await orbit.type("hello there");
  await orbit.type(ENTER);
  await orbit.turns(1);
  compactionStop.value = "max_tokens";
  await orbit.type("/compact");
  await orbit.type(ENTER);
  await orbit.seen("Nothing changed.");
  compactionStop.value = "end_turn";
  await orbit.type("next");
  await orbit.type(ENTER);
  await orbit.turns(2);
  expect(JSON.stringify((requests.at(-1) as { messages: unknown }).messages)).toContain("hello there");
}, 25_000);

test("/compact on an empty session does nothing", async () => {
  const orbit = await startOrbit();
  const before = compactions.length;
  await orbit.type("/compact");
  await orbit.type(ENTER);
  await orbit.seen("Nothing to compact.");
  expect(compactions.length).toBe(before);
}, 25_000);

test("a resumed session still shows what came before a compaction", async () => {
  const [cwd, home] = [scratch("orbit-compact-"), scratch("orbit-compact-home-")];
  const first = await startOrbit({ cwd, home });
  await first.type("the early prompt");
  await first.type(ENTER);
  await first.turns(1);
  await first.type("/compact");
  await first.type(ENTER);
  await first.seen("token summary");
  await stop();
  const second = await startOrbit({ cwd, home, args: ["-c"] });
  await second.seen("the early prompt");
}, 25_000);

test("orbit compacts a full conversation itself before the next prompt", async () => {
  const orbit = await startOrbit();
  usage.cache_read_input_tokens = 900_000;
  await orbit.type("zebra-two");
  await orbit.type(ENTER);
  await orbit.turns(1);
  usage.cache_read_input_tokens = 2000;
  const before = compactions.length;
  await orbit.type("third");
  await orbit.type(ENTER);
  await orbit.turns(2);
  expect(compactions.length).toBe(before + 1);
  await orbit.seen("Compacted the conversation.");
  const last = JSON.stringify((requests.at(-1) as { messages: unknown }).messages);
  expect(last).not.toContain("zebra-two");
  expect(last).toContain("third");
}, 25_000);

test("a compaction during a turn lets the turn go on", async () => {
  const orbit = await startOrbit();
  usage.cache_read_input_tokens = 900_000;
  const before = compactions.length;
  await orbit.type("read the package");
  await orbit.type(ENTER);
  await orbit.turns(1);
  usage.cache_read_input_tokens = 2000;
  expect(compactions.length).toBe(before + 1);
  // The summary request asks after the tool results and the kernel's note, in the same message.
  const asked = compactions.at(-1)!.messages.at(-1)!.content as { type: string }[];
  expect(asked.map((block) => block.type)).toEqual(["tool_result", "text", "text"]);
  const last = (requests.at(-1) as { messages: { role: string; content: any }[] }).messages;
  expect(last[0].content[0].text).toStartWith("<summary>");
  expect(JSON.stringify(last)).not.toContain("Continue with the task.");
}, 25_000);

const ESC = "\x1b";
const pressTwice = async (orbit: Awaited<ReturnType<typeof startOrbit>>) => {
  await orbit.type(ESC);
  await orbit.type(ESC);
};

test("esc esc rewinds: the file goes, the prompt returns, and the next request has no trace of the turn", async () => {
  const cwd = scratch("orbit-rewind-");
  const orbit = await startOrbit({ cwd, args: ["--permission-mode", "full-access"] });
  const note = join(cwd, "note.txt");
  await orbit.type("hello there");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.type("create the note");
  await orbit.type(ENTER);
  await orbit.turns(2);
  expect(existsSync(note)).toBe(true);
  await pressTwice(orbit);
  await orbit.seen("Rewind to before:");
  await orbit.type(ENTER);
  await orbit.seen("rewound 1 turn · restored 1 file");
  expect(existsSync(note)).toBe(false);
  await orbit.seen("create the note");
  await orbit.type("\x15");
  await orbit.type("something else");
  await orbit.type(ENTER);
  await orbit.turns(3);
  const last = JSON.stringify((requests.at(-1) as { messages: unknown }).messages);
  expect(last).toContain("something else");
  expect(last).toContain("hello there");
  expect(last).not.toContain("note.txt");
}, 25_000);

test("tab in rewind keeps the files", async () => {
  const cwd = scratch("orbit-rewind-keep-");
  const orbit = await startOrbit({ cwd, args: ["--permission-mode", "full-access"] });
  await orbit.type("create the note");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await pressTwice(orbit);
  await orbit.seen("Rewind to before:");
  await orbit.type(TAB);
  await orbit.seen("rewound 1 turn ·");
  expect(existsSync(join(cwd, "note.txt"))).toBe(true);
}, 25_000);

test("esc closes rewind, and an empty session has nothing to rewind", async () => {
  const orbit = await startOrbit();
  await pressTwice(orbit);
  await orbit.seen("Nothing to rewind.");
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await pressTwice(orbit);
  await orbit.seen("Rewind to before:");
  await orbit.type(ESC);
  await orbit.type("next");
  await orbit.type(ENTER);
  await orbit.turns(2);
  expect(orbit.wasSent("next")).toBe(true);
}, 25_000);

test("one esc during a run interrupts it, and rewind stays closed", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.working();
  await orbit.type(ESC);
  await orbit.seen("Interrupting");
  await orbit.seen("interrupted");
  await Bun.sleep(100);
  expect(orbit.screen()).not.toContain("Rewind to before:");
}, 25_000);

test("esc esc during a run interrupts it, then opens rewind", async () => {
  const orbit = await startOrbit({ delay: 30 });
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.working();
  await pressTwice(orbit);
  await orbit.seen("Interrupting");
  await orbit.seen("Rewind to before:");
  await orbit.type(ESC);
  await orbit.type("next");
  await orbit.type(ENTER);
  // The interrupted turn doesn't report "done", so this one is the first.
  await orbit.turns(1);
  expect(orbit.wasSent("next")).toBe(true);
}, 25_000);

test("/model with no argument opens a list, and enter selects", async () => {
  const orbit = await startOrbit();
  await orbit.type("/model");
  await orbit.type(ENTER);
  await orbit.seen("enter select · esc cancel");
  await orbit.type(UP);
  await orbit.type(ENTER);
  await orbit.seen("Model is now");
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect((requests.at(-1) as { model: string }).model).toBe("claude-fable-5");
}, 25_000);

test("esc leaves the model as it was, and the input works again", async () => {
  const orbit = await startOrbit();
  await orbit.type("/model");
  await orbit.type(ENTER);
  await orbit.seen("enter select · esc cancel");
  await orbit.type("\x1b");
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(orbit.screen()).not.toContain("Model is now");
  expect((requests.at(-1) as { model: string }).model).toBe("claude-opus-5-5");
}, 25_000);

test("/model <name> still switches straight away", async () => {
  const orbit = await startOrbit();
  await orbit.type("/model sonnet");
  await orbit.type(ENTER);
  await orbit.seen("Model is now");
  expect(orbit.screen()).not.toContain("enter select");
}, 25_000);

test("/effort and /permissions open a list too", async () => {
  const orbit = await startOrbit({ args: ["--permission-mode", "ask"] });
  await orbit.type("/effort");
  await orbit.type(ENTER);
  await orbit.seen("Effort:");
  await orbit.type(UP);
  await orbit.type(ENTER);
  await orbit.seen("Effort is now low.");
  await orbit.type("/permissions");
  await orbit.type(ENTER);
  await orbit.seen("Permission mode:");
  await orbit.type("\x1b[B");
  await orbit.type(ENTER);
  await orbit.seen("Permission mode is now auto.");
}, 25_000);

test("/effort says the next request starts a fresh cache once the session has a reply", async () => {
  const orbit = await startOrbit();
  // Before any prompt there is no cache to lose.
  await orbit.type("/effort high");
  await orbit.type(ENTER);
  await orbit.seen("Effort is now high.");
  expect(orbit.screen()).not.toContain("fresh cache");
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.turns(1);
  // The same effort again changes nothing.
  await orbit.type("/effort high");
  await orbit.type(ENTER);
  await orbit.type("/effort low");
  await orbit.type(ENTER);
  await orbit.seen("Effort is now low. The next request starts a fresh cache.");
  const screen = orbit.screen();
  expect(screen.match(/Effort is now high\./g)).toHaveLength(2);
  expect(screen.match(/starts a fresh cache/g)).toHaveLength(1);
}, 25_000);

test("/model with a new effort notes the fresh cache once", async () => {
  const orbit = await startOrbit();
  await orbit.type("hello");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.type("/model");
  await orbit.type(ENTER);
  await orbit.seen("enter select · esc cancel");
  // Right raises the effort of the highlighted model.
  await orbit.type("\x1b[C");
  await orbit.type(ENTER);
  await orbit.seen("Effort is now high.");
  expect(orbit.screen().match(/starts a fresh cache/g)).toHaveLength(1);
}, 25_000);

test("the status line keeps the same total as /usage", async () => {
  const orbit = await startOrbit();
  await orbit.type("read it");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.seen("medium · $0.0");
  await orbit.type("/usage");
  await orbit.type(ENTER);
  const total = orbit.screen().match(/medium · (\$\d+\.\d\d)/)![1];
  await orbit.seen(`${total} across 1 prompt`);
}, 25_000);

test("when a tool input arrives as broken JSON, orbit says so and asks again", async () => {
  brokenToolInputs.remaining = 1;
  try {
    const orbit = await startOrbit();
    await orbit.type("read it");
    await orbit.type(ENTER);
    await orbit.turns(1);
    await orbit.seen("A tool input arrived as broken JSON. Asking again.");
    expect(orbit.screen()).not.toContain("Unable to parse tool parameter JSON");
    expect(orbit.screen()).toContain("The package is called");
    expect(brokenToolInputs.remaining).toBe(0);
  } finally {
    brokenToolInputs.remaining = 0;
  }
}, 25_000);

test("a subagent started with orb run agent runs on the model the command picked", async () => {
  const orbit = await startOrbit();
  await orbit.type("delegate this on haiku");
  await orbit.type(ENTER);
  await orbit.turns(1);
  await orbit.seen("orb run agent");
  expect(requests[0].model).not.toBe("claude-haiku-5-5");
  expect(requests.some((request) => request.model === "claude-haiku-5-5")).toBe(true);
}, 25_000);

test("closing the terminal stops running commands", async () => {
  const orbit = await startOrbit();
  const runs = () => Bun.spawnSync(["pgrep", "-f", "^sleep 26\\.5$"]).exitCode === 0;
  await orbit.type("please push slowly");
  await orbit.type(ENTER);
  for (let tries = 0; tries < 500 && !runs(); tries++) await Bun.sleep(10);
  expect(runs()).toBe(true);
  orbit.hangUp();
  await orbit.exited();
  // A signalled process takes a moment to go. A survivor would stay.
  for (let tries = 0; tries < 100 && runs(); tries++) await Bun.sleep(10);
  const stopped = !runs();
  Bun.spawnSync(["pkill", "-9", "-f", "^sleep 26\\.5$"]);
  expect(stopped).toBe(true);
}, 25_000);

test("a resumed session warms the cache on the first key, and the cost counts", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-composer-")));
  const home = mkdtempSync(join(tmpdir(), "orbit-composer-home-"));
  const first = await startOrbit({ cwd, home });
  await first.type("read it");
  await first.type(ENTER);
  await first.turns(1);
  await stop();

  const second = await startOrbit({ cwd, home, args: ["-c"] });
  const warmups = () => requests.filter((request) => request.max_tokens === 0).length;
  await Bun.sleep(200);
  expect(warmups()).toBe(0);
  await second.type("x");
  await second.seen("history cached");
  expect(warmups()).toBe(1);
}, 25_000);

test("/new keeps MCP servers running in the same folder", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-composer-home-"));
  const log = join(home, "server-starts");
  const server = { command: "sh", args: ["-c", `echo start >> ${log}; exec sleep 5`] };
  writeFileSync(join(home, "mcp.json"), JSON.stringify({ mcpServers: { counter: server } }));
  const orbit = await startOrbit({ home });
  for (let tries = 0; tries < 300 && !existsSync(log); tries++) await Bun.sleep(10);
  await orbit.type("/new");
  await orbit.type(ENTER);
  await Bun.sleep(400);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
}, 25_000);

test("/new finds a skill added during the session", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-composer-home-"));
  const orbit = await startOrbit({ home });
  await Bun.sleep(200);
  mkdirSync(join(home, "skills", "late-skill"), { recursive: true });
  writeFileSync(
    join(home, "skills", "late-skill", "SKILL.md"),
    "---\nname: late-skill\ndescription: Added late\n---\nBody\n",
  );
  await orbit.type("/new");
  await orbit.type(ENTER);
  await orbit.type("read it");
  await orbit.type(ENTER);
  await orbit.turns(1);
  expect(JSON.stringify(requests[0].messages)).toContain("late-skill");
}, 25_000);
