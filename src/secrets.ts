import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir } from "./core";

// A secret orbit keeps, such as an API key: in the OS keychain through Bun.secrets (the macOS
// Keychain, or libsecret on Linux), else in a file only the user can read.
export type Secret = {
  read(): Promise<string | null>;
  // Returns where it was saved, for the user.
  write(value: string): Promise<string>;
  remove(): Promise<void>;
};

const SERVICE = "orbit";

export function storedSecret(name: string, file: string): Secret {
  return {
    async read() {
      try {
        const value = await Bun.secrets.get({ service: SERVICE, name });
        if (value) return value;
      } catch {
        // No keychain or secret service available. Fall back to the file.
      }
      try {
        return readFileSync(file, "utf8").trim() || null;
      } catch {
        return null;
      }
    },

    async write(value) {
      try {
        await Bun.secrets.set({ service: SERVICE, name, value });
        return process.platform === "darwin" ? "the macOS Keychain" : "the system keyring";
      } catch {
        ensureDir(dirname(file));
        writeFileSync(file, `${value}\n`, { mode: 0o600 });
        return file;
      }
    },

    async remove() {
      try {
        await Bun.secrets.delete({ service: SERVICE, name });
      } catch {}
      try {
        writeFileSync(file, "", { mode: 0o600 });
      } catch {}
    },
  };
}
