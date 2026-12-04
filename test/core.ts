// The core that in-process tests share. Its home is the throwaway folder from test/setup.ts.
// Scripts that tests spawn inherit that folder through CLUE_HOME.
import { Core } from "../src/core/host";

export const testCore = new Core({ home: process.env.CLUE_HOME! });
