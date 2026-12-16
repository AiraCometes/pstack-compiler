import { describe, expect, test } from "bun:test";
import {
  injectPstackSkillBlock,
  PSTACK_SKILL_BLOCK_END,
  PSTACK_SKILL_BLOCK_START,
} from "../src/integrations/t3-pstack.ts";

describe("t3-pstack skill overlay injection", () => {
  test("injects a marked block before the Playbooks section", () => {
    const original = [
      "# Poteto mode",
      "",
      "## Auto",
      "",
      "Use any MCP tool.",
      "",
      "## Playbooks",
      "",
      "Match the task.",
      "",
    ].join("\n");
    const injected = injectPstackSkillBlock(original);
    expect(injected).toContain(PSTACK_SKILL_BLOCK_START);
    expect(injected).toContain(PSTACK_SKILL_BLOCK_END);
    expect(injected).toContain("pstack_start(playbook, task, cwd)");
    expect(injected.indexOf(PSTACK_SKILL_BLOCK_START)).toBeLessThan(
      injected.indexOf("## Playbooks"),
    );
    expect(injected.indexOf(PSTACK_SKILL_BLOCK_END)).toBeLessThan(
      injected.indexOf("## Playbooks"),
    );
  });

  test("is idempotent and refreshes an older overlay block", () => {
    const base = "# Poteto mode\n\n## Playbooks\n\nMatch the task.\n";
    const first = injectPstackSkillBlock(base);
    const second = injectPstackSkillBlock(first);
    expect(second).toBe(first);
    expect(second.match(new RegExp(PSTACK_SKILL_BLOCK_START, "g"))).toHaveLength(1);

    const stale = first.replace(
      /<!-- pstack-compiler:start -->[\s\S]*?<!-- pstack-compiler:end -->/,
      `${PSTACK_SKILL_BLOCK_START}\nold\n${PSTACK_SKILL_BLOCK_END}`,
    );
    const refreshed = injectPstackSkillBlock(stale);
    expect(refreshed).toContain("pstack_start(playbook, task, cwd)");
    expect(refreshed).not.toContain("\nold\n");
    expect(refreshed.match(new RegExp(PSTACK_SKILL_BLOCK_START, "g"))).toHaveLength(1);
  });

  test("appends the block when no Playbooks heading exists", () => {
    const injected = injectPstackSkillBlock("# Custom skill\n\nDo things.\n");
    expect(injected).toContain(PSTACK_SKILL_BLOCK_START);
    expect(injected).toContain("Do things.");
  });
});
