import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { artifactTools } from "./artifactTool.ts";
import { createBotSkillsService } from "./botSkills.ts";
import { MEMORY_TOOL_SPECS } from "./memories.ts";

const directory = new URL("../../docs/task-skills/", import.meta.url);
const templates = existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".md") && name !== "README.md") : [];
const skip = templates.length === 0 && "no task Skill templates in this checkout";

function sections(text: string) {
  const parts = Object.fromEntries([...text.matchAll(/^## (name|description|instructions)\n\n([\s\S]*?)(?=\n## |\s*$)/gm)].map(([, key, body]) => [key, body.trim()]));
  return parts as { name?: string; description?: string; instructions?: string };
}

test("every task Skill template saves unchanged through the host Skill validator", { skip }, () => {
  assert.ok(templates.length >= 4);
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-task-skills-"));
  try {
    const service = createBotSkillsService({ dataDir, now: () => 1 });
    for (const file of templates) {
      const { name, description, instructions } = sections(readFileSync(new URL(file, directory), "utf8"));
      assert.ok(name && description && instructions, `${file} needs name, description and instructions sections`);
      const saved = service.save({ name, description, instructions }, service.state().revision).skills.at(-1)!;
      assert.deepEqual([saved.name, saved.description, saved.instructions], [name, description, instructions], `${file} must fit the Settings limits without normalization`);
    }
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("tools and parameters named by task Skills exist in the host tool specs", { skip }, () => {
  const specs = [...MEMORY_TOOL_SPECS, ...artifactTools({} as never, "assistant" as never, [], async () => { throw new Error("unused"); }).specs];
  const properties = (name: string) => Object.keys((specs.find((spec) => spec.name === name)?.inputSchema as { properties?: object } | undefined)?.properties ?? {});
  for (const file of templates) {
    const text = readFileSync(new URL(file, directory), "utf8");
    for (const [, tool, args] of text.matchAll(/\b(publish_artifact|recall_memories|remember|forget)\b(?:\(\{([^}]*)\}\))?/g)) {
      assert.ok(specs.some((spec) => spec.name === tool), `${file}: ${tool} is not a host tool`);
      for (const arg of (args ?? "").split(",").map((part) => part.split(":")[0].trim()).filter(Boolean)) {
        assert.ok(properties(tool).includes(arg), `${file}: ${tool} has no ${arg} parameter`);
      }
    }
    for (const [, list] of text.matchAll(/remember 的 ([A-Za-z/]+)/g)) {
      for (const arg of list.split("/")) assert.ok(properties("remember").includes(arg), `${file}: remember has no ${arg}`);
    }
  }
});
