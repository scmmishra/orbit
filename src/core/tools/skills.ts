import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkFields, type Tool } from "./types";

function listResources(dir: string, base = dir, out: string[] = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) listResources(full, base, out);
    else if (entry !== "SKILL.md") out.push(relative(base, full));
  }
  return out;
}

export const skillTool: Tool<{ name: string; resource?: string }> = {
  name: "skill",
  description: "Read a skill's instructions (SKILL.md), or one of its reference files with resource.",
  schema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Skill name from the context block." },
      resource: { type: "string", description: "Path of a file inside the skill folder." },
    },
    required: ["name"],
    additionalProperties: false,
  },
  kind: "skill",
  readOnly: true,
  label: (input, done) =>
    `${done ? "Read" : "Reading"} skill ${input.name}${input.resource ? ` ${input.resource}` : ""}`,
  validate: (input) => checkFields(input, { name: "string", resource: "string?" }),
  async run(input, context) {
    const skill = context.skills().find((item) => item.name === input.name);
    if (!skill) return { content: `No skill named ${input.name}.`, isError: true };
    if (input.resource) {
      const file = resolve(skill.dir, input.resource);
      if (!file.startsWith(skill.dir) || !existsSync(file))
        return { content: `No file ${input.resource} in skill ${skill.name}.`, isError: true };
      return { content: readFileSync(file, "utf8") };
    }
    const resources = listResources(skill.dir);
    const text = readFileSync(join(skill.dir, "SKILL.md"), "utf8");
    return { content: resources.length ? `${text}\n\nFiles in this skill: ${resources.join(", ")}` : text };
  },
};
