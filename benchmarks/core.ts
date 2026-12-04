import { Core } from "../src/core/host";

// The core for a benchmark's own home. The benchmarks run orbit in other processes for anything
// that calls the model, so this one has no credential.
export const benchCore = (home: string) =>
  new Core({ home, credential: () => Promise.reject(new Error("The benchmark makes no model calls in-process.")) });
