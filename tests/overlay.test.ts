import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  injectPstackSkillBlock,
  patchT3SettingsForCodexPlugin,
  PSTACK_SKILL_BLOCK_END,
  PSTACK_SKILL_BLOCK_START,
  setCodexPstackPluginEnabled,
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

  test("patches Codex provider launch args and honors environment overrides", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pstack-settings-test-"));
    try {
      const settingsPath = path.join(dir, "settings.json");
      writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            providerInstances: {
              codex: {
                driver: "codex",
                config: { launchArgs: "-c plugins.t3-pstack@t3-pstack.enabled=true" },
              },
              "magpie-codex": {
                driver: "codex",
                config: { launchArgs: '-c model_provider="magpie"' },
              },
              managed: {
                driver: "codex",
                config: { setupMode: "managed" },
              },
              overridden: {
                driver: "codex",
                config: { launchArgs: "" },
                environment: [{ name: "T3CODE_CODEX_LAUNCH_ARGS", value: "--strict-config" }],
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );
      const first = patchT3SettingsForCodexPlugin(settingsPath);
      expect(first.changed).toBe(true);
      expect(first.instances.sort()).toEqual(["magpie-codex", "overridden"]);
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        providerInstances: Record<string, { config: { launchArgs?: string }; environment?: Array<{ value?: string }> }>;
      };
      expect(parsed.providerInstances["magpie-codex"]?.config.launchArgs).toContain(
        "plugins.t3-pstack@t3-pstack.enabled=true",
      );
      expect(parsed.providerInstances.overridden?.environment?.[0]?.value).toBe(
        "--strict-config -c plugins.t3-pstack@t3-pstack.enabled=true",
      );
      expect(parsed.providerInstances.managed?.config.launchArgs).toBeUndefined();
      const second = patchT3SettingsForCodexPlugin(settingsPath);
      expect(second.changed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enables the Codex plugin in config.toml without disturbing other sections", () => {
    const source = [
      '[plugins."t3-pstack@t3-pstack"]',
      "enabled = false",
      "",
      "[marketplaces.t3-pstack]",
      'source = "local"',
      "",
    ].join("\n");
    const enabled = setCodexPstackPluginEnabled(source, true);
    expect(enabled).toContain('[plugins."t3-pstack@t3-pstack"]\nenabled = true');
    expect(enabled).toContain('source = "local"');
    const appended = setCodexPstackPluginEnabled("model = \"x\"\n", true);
    expect(appended).toContain('[plugins."t3-pstack@t3-pstack"]\nenabled = true');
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
