import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { CLUE_HOME, paths } from "../config";
import { ensureDir } from "../core/fs";
import type { PromptImage } from "../core/sessions/session";
import { columns, rows, style, width } from "./ansi";
import { FilePicker, MAX_ROWS, mentionText, type RecentPaths } from "./file-mention";
import type { Key, LiveFrame } from "./screen";

const PROMPT = "┃ ";
const HISTORY_LIMIT = 500;
const PASTE_FOLD_LINES = 12;
const IMAGE_PLACEHOLDER = /\[Image #(\d+)\]/g;
const PICKER_MIN_ROWS = 3;
const COMMAND_ROWS = 8;

// Splits a line into rows of at most `room` columns. An escape code in pasted text can make
// the native slice differ from the source, and then one character moves on instead.
export function splitRows(text: string, room: number) {
  const rows: string[] = [];
  let rest = text;
  do {
    let row = Bun.sliceAnsi(rest, 0, room);
    // A wide character across the limit stays in the slice, so it moves to the next row.
    if (width(row) > room) row = Bun.sliceAnsi(rest, 0, room - 1);
    const take = row && rest.startsWith(row) ? row.length : 1;
    rows.push(rest.slice(0, take));
    rest = rest.slice(take);
  } while (rest.length);
  return rows;
}

export type Command = { name: string; description: string };

// A small line editor: multi-line input, history, paste, word movement.
export class Editor {
  text = "";
  cursor = 0;
  private history: string[] = [];
  private historyIndex = -1;
  private draft = "";
  private completionIndex = 0;
  // Images by the number in their placeholder. Numbers never repeat, so a draft that
  // comes back from the queue can't clash with what was typed since.
  private attached = new Map<number, PromptImage>();
  private nextImage = 1;
  private picker: FilePicker;
  private commands: () => Command[];

  constructor(
    commands: Command[] | (() => Command[]),
    readPaths: () => Promise<string[]> = async () => [],
    onPathsRead: () => void = () => {},
    readRecent?: () => Promise<RecentPaths>,
  ) {
    this.commands = typeof commands === "function" ? commands : () => commands;
    this.picker = new FilePicker(readPaths, onPathsRead, readRecent);
    try {
      if (existsSync(paths.history)) {
        // parseChunk keeps what comes before a damaged line.
        const { values } = Bun.JSONL.parseChunk(readFileSync(paths.history, "utf8"));
        this.history = (values as string[]).slice(-HISTORY_LIMIT);
      }
    } catch {
      this.history = [];
    }
  }

  remember(entry: string) {
    if (!entry.trim() || this.history.at(-1) === entry) return;
    this.history.push(entry);
    try {
      ensureDir(CLUE_HOME);
      appendFileSync(paths.history, `${JSON.stringify(entry)}\n`);
    } catch {}
  }

  clear() {
    this.text = "";
    this.cursor = 0;
    this.historyIndex = -1;
    this.completionIndex = 0;
    this.attached.clear();
  }

  get hasCompletions() {
    return this.matches().length > 0 || this.pickerOpen;
  }

  get pickerOpen() {
    return this.picks().length > 0;
  }

  private picks() {
    this.picker.update(this.text, this.cursor);
    return this.picker.matches;
  }

  // A draft that comes back already holds its mentions, so it doesn't open the picker.
  closePicker() {
    this.picker.update(this.text, this.cursor);
    this.picker.close();
  }

  private pickKey(key: Key): "handled" | null {
    if (key.name === "up" || (key.ctrl && key.name === "p")) this.picker.move(-1);
    else if (key.name === "down" || (key.ctrl && key.name === "n")) this.picker.move(1);
    else if (key.name === "escape") this.picker.close();
    else if (key.name === "enter" || key.name === "tab") this.acceptPick(key.name === "tab");
    else return null;
    return "handled";
  }

  // Tab on a folder keeps the mention open, so the search continues inside the folder.
  private acceptPick(openFolder: boolean) {
    const { mention, matches, index } = this.picker;
    if (!mention) return;
    const path = matches[index];
    const written = mentionText(path);
    const value = openFolder && path.endsWith("/") ? written.replace(/"$/, "") : `${written} `;
    this.text = this.text.slice(0, mention.start) + value + this.text.slice(mention.end);
    this.cursor = mention.start + value.length;
  }

  // Adds an image at the cursor, shown as a placeholder.
  attach(image: PromptImage) {
    this.insert(this.placeholderFor(image));
  }

  // Inserts pasted text, with the listed spans replaced by image placeholders.
  paste(text: string, found: { start: number; end: number; image: PromptImage }[]) {
    let result = "";
    let position = 0;
    for (const { start, end, image } of found) {
      result += text.slice(position, start) + this.placeholderFor(image);
      position = end;
    }
    this.insert(result + text.slice(position));
  }

  // The images whose placeholders are still in the text, in the order they appear.
  images() {
    return this.placeholderIds(this.text).flatMap((id) => this.attached.get(id) ?? []);
  }

  // Puts a draft back, in front of anything typed since.
  restore(text: string, images: PromptImage[]) {
    this.placeholderIds(text).forEach((id, index) => {
      if (images[index]) this.attached.set(id, images[index]);
    });
    this.text = this.text ? `${text}\n${this.text}` : text;
    this.cursor = this.text.length;
    this.historyIndex = -1;
    this.completionIndex = 0;
    this.closePicker();
  }

  private placeholderFor(image: PromptImage) {
    const id = this.nextImage++;
    this.attached.set(id, image);
    return `[Image #${id}]`;
  }

  private placeholderIds(text: string) {
    return [...text.matchAll(IMAGE_PLACEHOLDER)].map((match) => Number(match[1]));
  }

  // The placeholder that ends at the cursor, when it holds an attached image.
  private placeholderBeforeCursor() {
    const match = this.text.slice(0, this.cursor).match(/\[Image #(\d+)\]$/);
    return match && this.attached.has(Number(match[1])) ? match[0] : null;
  }

  private insert(value: string) {
    this.text = this.text.slice(0, this.cursor) + value + this.text.slice(this.cursor);
    this.cursor += value.length;
    this.completionIndex = 0;
  }

  private matches(): Command[] {
    if (!this.text.startsWith("/") || this.text.includes(" ") || this.text.includes("\n")) return [];
    return this.commands().filter((command) => command.name.startsWith(this.text.slice(1)));
  }

  private wordLeft() {
    let index = this.cursor;
    while (index > 0 && /\s/.test(this.text[index - 1])) index--;
    while (index > 0 && !/\s/.test(this.text[index - 1])) index--;
    return index;
  }

  private wordRight() {
    let index = this.cursor;
    while (index < this.text.length && /\s/.test(this.text[index])) index++;
    while (index < this.text.length && !/\s/.test(this.text[index])) index++;
    return index;
  }

  private lineBounds() {
    const start = this.text.lastIndexOf("\n", this.cursor - 1) + 1;
    const end = this.text.indexOf("\n", this.cursor);
    return { start, end: end === -1 ? this.text.length : end };
  }

  // Returns "submit" when Enter should send the text.
  handle(key: Key): "submit" | "handled" | "ignored" {
    const picked = this.pickerOpen ? this.pickKey(key) : null;
    if (picked) return picked;
    const result = this.edit(key);
    this.picker.update(this.text, this.cursor);
    return result;
  }

  private edit(key: Key): "submit" | "handled" | "ignored" {
    switch (key.name) {
      case "char":
        this.insert(key.text ?? "");
        return "handled";
      case "paste":
        this.insert(key.text ?? "");
        return "handled";
      case "newline":
        this.insert("\n");
        return "handled";
      case "enter": {
        // A trailing backslash continues the input on a new line.
        if (this.text[this.cursor - 1] === "\\") {
          this.text = this.text.slice(0, this.cursor - 1) + this.text.slice(this.cursor);
          this.cursor -= 1;
          this.insert("\n");
          return "handled";
        }
        const matches = this.matches();
        const exact = this.commands().some((command) => command.name === this.text.slice(1));
        if (matches.length && (!exact || this.completionIndex > 0)) {
          this.text = `/${matches[this.completionIndex % matches.length].name}`;
          this.cursor = this.text.length;
        }
        return this.text.trim() ? "submit" : "handled";
      }
      case "tab": {
        const matches = this.matches();
        if (matches.length) {
          this.text = `/${matches[this.completionIndex % matches.length].name} `;
          this.cursor = this.text.length;
          this.completionIndex += 1;
        }
        return "handled";
      }
      case "backspace":
        if (key.meta) {
          const start = this.wordLeft();
          this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
          this.cursor = start;
        } else if (this.placeholderBeforeCursor()) {
          const start = this.cursor - this.placeholderBeforeCursor()!.length;
          this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
          this.cursor = start;
        } else if (this.cursor > 0) {
          const previous = String.fromCodePoint(this.text.codePointAt(this.cursor - 1) ?? 0).length === 2 ? 2 : 1;
          this.text = this.text.slice(0, this.cursor - previous) + this.text.slice(this.cursor);
          this.cursor -= previous;
        }
        this.completionIndex = 0;
        return "handled";
      case "delete":
        this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1);
        return "handled";
      case "left":
        this.cursor = key.meta ? this.wordLeft() : Math.max(0, this.cursor - 1);
        return "handled";
      case "right":
        this.cursor = key.meta ? this.wordRight() : Math.min(this.text.length, this.cursor + 1);
        return "handled";
      case "home":
        this.cursor = this.lineBounds().start;
        return "handled";
      case "end":
        this.cursor = this.lineBounds().end;
        return "handled";
      case "up":
      case "down":
        return this.moveVertical(key.name === "up" ? -1 : 1);
    }
    if (key.ctrl) {
      switch (key.name) {
        case "a":
          this.cursor = this.lineBounds().start;
          return "handled";
        case "e":
          this.cursor = this.lineBounds().end;
          return "handled";
        case "u": {
          const { start } = this.lineBounds();
          this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
          this.cursor = start;
          return "handled";
        }
        case "k": {
          const { end } = this.lineBounds();
          this.text = this.text.slice(0, this.cursor) + this.text.slice(end);
          return "handled";
        }
        case "w": {
          const start = this.wordLeft();
          this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
          this.cursor = start;
          return "handled";
        }
        case "p":
          return this.moveVertical(-1);
        case "n":
          return this.moveVertical(1);
      }
    }
    return "ignored";
  }

  // Up and down move through the command list when it is open. A command recalled from
  // history also opens the list, so history keeps those keys until it is left. Otherwise
  // they move between lines, and through history from the first or last line.
  private moveVertical(direction: -1 | 1): "handled" {
    const matches = this.historyIndex === -1 ? this.matches() : [];
    if (matches.length) {
      this.completionIndex = (this.completionIndex + direction + matches.length) % matches.length;
      return "handled";
    }
    const { start, end } = this.lineBounds();
    const onFirst = start === 0;
    const onLast = end === this.text.length;
    if ((direction === -1 && !onFirst) || (direction === 1 && !onLast)) {
      const column = this.cursor - start;
      if (direction === -1) {
        const previousStart = this.text.lastIndexOf("\n", start - 2) + 1;
        this.cursor = Math.min(previousStart + column, start - 1);
      } else {
        const nextEnd = this.text.indexOf("\n", end + 1);
        this.cursor = Math.min(end + 1 + column, nextEnd === -1 ? this.text.length : nextEnd);
      }
      return "handled";
    }
    if (this.history.length === 0) return "handled";
    if (direction === -1) {
      if (this.historyIndex === -1) {
        this.draft = this.text;
        this.historyIndex = this.history.length;
      }
      this.historyIndex = Math.max(0, this.historyIndex - 1);
      this.text = this.history[this.historyIndex];
    } else {
      if (this.historyIndex === -1) return "handled";
      this.historyIndex += 1;
      if (this.historyIndex >= this.history.length) {
        this.historyIndex = -1;
        this.text = this.draft;
      } else this.text = this.history[this.historyIndex];
    }
    this.cursor = this.text.length;
    this.closePicker();
    return "handled";
  }

  // The input as live lines, with the cursor position. `footer` goes under it,
  // after a blank line, unless the file picker or command completions take its place.
  frame(footer: string): LiveFrame {
    const max = columns() - 1;
    const prompt = style.brand(PROMPT);
    if (!this.text) return { lines: [prompt, "", footer], cursor: { row: 0, col: width(PROMPT) } };
    const lines: string[] = [];
    let cursorRow = 0;
    let cursorCol = width(PROMPT);
    const logical = this.text.split("\n");
    // A long paste shows folded until the cursor moves into it.
    const folded = logical.length > PASTE_FOLD_LINES && this.cursor === this.text.length;
    let offset = 0;
    const visible = folded
      ? [...logical.slice(0, 3), `… ${logical.length - 6} more lines`, ...logical.slice(-3)]
      : logical;
    visible.forEach((line, index) => {
      const lead = prompt;
      const leadWidth = width(PROMPT);
      const room = Math.max(10, max - leadWidth);
      const pieces = splitRows(line, room);
      const isFoldMarker = folded && index === 3;
      const lineStart = offset;
      pieces.forEach((piece, pieceIndex) => {
        lines.push(lead + (isFoldMarker ? style.faint(piece) : piece));
      });
      if (!folded) {
        const lineEnd = lineStart + line.length;
        if (this.cursor >= lineStart && this.cursor <= lineEnd) {
          let column = this.cursor - lineStart;
          let pieceIndex = 0;
          while (pieceIndex < pieces.length - 1 && column > pieces[pieceIndex].length) {
            column -= pieces[pieceIndex].length;
            pieceIndex += 1;
          }
          cursorRow = lines.length - pieces.length + pieceIndex;
          cursorCol = leadWidth + width(pieces[pieceIndex].slice(0, column));
        }
        offset = lineEnd + 1;
      }
    });
    if (folded) {
      cursorRow = lines.length - 1;
      cursorCol = width(PROMPT) + width(logical.at(-1) ?? "");
    }
    const matches = this.matches();
    const picks = this.picks();
    lines.push("");
    if (picks.length) {
      const room = Math.max(PICKER_MIN_ROWS, Math.min(MAX_ROWS, rows() - lines.length - 2));
      const top = Math.max(0, this.picker.index - room + 1);
      picks.slice(top, top + room).forEach((path, offset) => {
        const shown = width(path) > max - 2 ? `…${Bun.sliceAnsi(path, 3 - max)}` : path;
        lines.push(
          offset + top === this.picker.index ? style.brand(`› ${style.accent(shown)}`) : style.muted(`  ${shown}`),
        );
      });
    } else if (matches.length) {
      const size = Math.max(...matches.map((command) => command.name.length)) + 3;
      const selected = this.completionIndex % matches.length;
      const top = Math.max(0, selected - COMMAND_ROWS + 1);
      for (const [offset, command] of matches.slice(top, top + COMMAND_ROWS).entries()) {
        const active = offset + top === selected;
        const name = `/${command.name}`.padEnd(size);
        lines.push(`${active ? style.accent(name) : style.muted(name)}${style.faint(command.description)}`);
      }
    } else lines.push(footer);
    return { lines, cursor: { row: cursorRow, col: cursorCol } };
  }
}
