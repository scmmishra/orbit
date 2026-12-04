// The settings the core reads: the model and effort of each request, and the permission mode and
// rules. The host decides where they come from, such as a settings file or flags.

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const PERMISSION_MODES = ["ask", "auto", "full-access"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const RULE_VALUES = ["allow", "ask", "deny"] as const;
export type RuleValue = (typeof RULE_VALUES)[number];
export type PermissionRules = Record<string, RuleValue | Record<string, RuleValue>>;
export const isRuleValue = (value: unknown): value is RuleValue => RULE_VALUES.includes(value as RuleValue);

export type Settings = {
  model: string;
  effort: Effort;
  permission_mode: PermissionMode;
  permission: PermissionRules;
};

export const DEFAULT_SETTINGS: Settings = {
  model: "claude-opus-5-5",
  effort: "medium",
  permission_mode: "auto",
  permission: {},
};
