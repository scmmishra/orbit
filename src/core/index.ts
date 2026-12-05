// orbit's core: the agent loop, sessions, tools, permissions, MCP servers and skills. A program runs
// it by building a Core from a CoreHost, and passes that Core to every part it uses. Everything a
// host may use is exported here. The rest of src/core is internal.

export { Core, type CoreHost, type CorePaths } from "./host";

// Settings the core reads. A host keeps and saves them.
export {
  DEFAULT_SETTINGS,
  EFFORTS,
  PERMISSION_MODES,
  RULE_VALUES,
  type Effort,
  type PermissionMode,
  type PermissionRules,
  type RuleValue,
  type Settings,
} from "./settings";

// The agent and its turns.
export { Agent, type AgentEvents, type AgentOptions, type ConfirmAnswer, type Steer } from "./agent/loop";
export type { UndoResult } from "./agent/undo";
export { gitBranch } from "./agent/context";
export {
  advisorOf,
  apiModel,
  compactAt,
  cost,
  DEFAULT_COMPACT_AT,
  KNOWN_MODELS,
  modelLabel,
  PAIR_EFFORTS,
  pairEffort,
  providerModels,
  providerOf,
  resolveModel,
} from "./providers/models";

// The providers, and what a model call reports, in orbit's terms.
export { DEFAULT_PROVIDER, providerName, providerSignIn, type ProviderId } from "./providers/registry";
export type { OAuthClient, SignIn, SignInTokens } from "./providers/provider";
export {
  ModelError,
  type AssistantMessage,
  type Credential,
  type ImageBlock,
  type Message,
  type ModelErrorKind,
  type Spend,
  type Usage,
  type UserMessage,
} from "./providers/types";

// Sessions: one conversation each, saved as a JSONL file under the host's home.
export {
  lastContextSize,
  promptText,
  readRecords,
  Session,
  steerText,
  totalCost,
  type CompactionRecord,
  type RewindPoint,
  type SpendRecord,
  type ToolRecord,
  type TurnRecord,
} from "./sessions/session";
export type { SessionMeta } from "./sessions/session-index";
export {
  latestSessionFile,
  listSessions,
  nameFormatProblem,
  nameTaken,
  realFolder,
  resolveSession,
  sessionFile,
  sessionFiles,
  sessionNamedIn,
} from "./sessions/lookup";

// `orb`, the command a process runs to reach the kernel of its session.
export { orb } from "./kernel/client";

// Permissions, skills and MCP servers.
export { Permissions, ruleProblems } from "./permissions/permissions";
export { discoverSkills, type Skill } from "./skills";
export { forgetLogin, McpManager } from "./mcp/manager";
export {
  loadServers,
  projectMcpFile,
  removeServer,
  saveServer,
  setApproval,
  transportOf,
  type ServerConfig,
} from "./mcp/config";

// Images in a prompt, and helpers the orbit app shares with the core.
export { display, encodeImage, isLargeImage, MAX_IMAGE_BYTES, shrinkImage } from "./tools/files";
export { msSince, now, uptimeMs } from "./clock";
export { ensureDir, isObject, readJson, type JsonObject } from "./fs";
