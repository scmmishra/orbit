// package.json is the one place the version is set. The release workflow publishes when it changes.
import { version } from "../../package.json" with { type: "json" };

export const VERSION = version;
