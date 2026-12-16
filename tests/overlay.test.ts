import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

  test("installer runner exits after the final report even if the installer leaves a handle open", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pstack-runner-test-"));
    try {
      const fakeInstaller = path.join(dir, "fake-installer.mjs");
      writeFileSync(
        fakeInstaller,
        [
          "console.log('T3 on | setup | ok');",
          "process.exitCode = 0;",
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n"),
        "utf8",
      );
      const runnerPath = fileURLToPath(
        new URL("../src/integrations/t3-pstack-installer-runner.mjs", import.meta.url),
      );
      const started = Date.now();
      const result = spawnSync(process.execPath, [runnerPath, fakeInstaller], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      });
      expect(result.status).toBe(0);
      expect(Date.now() - started).toBeLessThan(4000);
      expect(result.stdout).toContain("T3 on | setup | ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
