import { DEFAULT_COMPACT_AT, modelLabel } from "../core/agent/models";
import {
  lastContextSize,
  totalCost,
  type CompactionRecord,
  type SpendRecord,
  type TurnRecord,
} from "../core/sessions/session";
import { money, style, tokens } from "./ansi";

const LABEL_WIDTH = 10;
const BAR_WIDTH = 24;

const row = (label: string, value: string) => `  ${style.muted(label.padEnd(LABEL_WIDTH))}${value}`;

function contextRows(turns: TurnRecord[], compactions: CompactionRecord[], compactAt: number) {
  const used = lastContextSize(turns, compactions);
  if (used === undefined) return [row("Context", style.muted("Shows after the next reply."))];
  const share = used / compactAt;
  const filled = Math.min(BAR_WIDTH, Math.round(share * BAR_WIDTH));
  const bar = style.brand("█".repeat(filled)) + style.faint("░".repeat(BAR_WIDTH - filled));
  return [
    row(
      "Context",
      `${style.accent(tokens(used))} ${style.muted(`of ${tokens(compactAt)} before compaction (${Math.round(share * 100)}%)`)}`,
    ),
    row("", bar),
  ];
}

// Lines for /usage: how full the context is, what the session cost, and where the tokens went.
export function usageReport(
  turns: TurnRecord[],
  compactions: CompactionRecord[] = [],
  rewound: TurnRecord[] = [],
  spends: SpendRecord[] = [],
  compactAt = DEFAULT_COMPACT_AT,
) {
  const paidFor = [...turns, ...rewound, ...compactions, ...spends];
  if (!paidFor.length) return [row("Context", style.muted("No prompts yet.")), ""];
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0 };
  const models = new Map<string, number>();
  let unpriced = 0;
  for (const { usage, model, cost: turnCost } of paidFor) {
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += usage[key];
    if (turnCost === null) unpriced += 1;
    models.set(model, (models.get(model) ?? 0) + (turnCost ?? 0));
  }
  const prompts = `${turns.length} ${turns.length === 1 ? "prompt" : "prompts"}`;
  const allInput = total.input + total.cacheRead + total.cacheWrite;
  return [
    ...contextRows(turns, compactions, compactAt),
    row(
      "Cost",
      `${style.accent(money(totalCost(turns, rewound, compactions, spends)))} ${style.muted(`across ${prompts}`)}${unpriced ? style.orange(`, ${unpriced} with no known price`) : ""}`,
    ),
    row(
      "Tokens",
      style.muted(
        `${tokens(total.input)} in · ${tokens(total.cacheRead)} cache read · ${tokens(total.cacheWrite)} cache write · ${tokens(total.output)} out`,
      ),
    ),
    row(
      "Cache",
      style.muted(`${allInput ? Math.round((total.cacheRead / allInput) * 100) : 0}% of input came from the cache`),
    ),
    ...(total.webSearches
      ? [row("Web", style.muted(`${total.webSearches} ${total.webSearches === 1 ? "search" : "searches"}`))]
      : []),
    ...(models.size > 1
      ? [
          row(
            "Models",
            style.muted([...models].map(([model, spent]) => `${modelLabel(model)} ${money(spent)}`).join(" · ")),
          ),
        ]
      : []),
    "",
  ];
}
