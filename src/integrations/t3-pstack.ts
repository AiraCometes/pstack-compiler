import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PSTACK_SKILL_BLOCK_START = "<!-- pstack-compiler:start -->";
export const PSTACK_SKILL_BLOCK_END = "<!-- pstack-compiler:end -->";

export interface T3PstackUpdateOptions {
  mirrorDir?: string | undefined;
  upstreamUrl?: string | undefined;
  install?: boolean | undefined;
  installerArgs?: string[] | undefined;
  log?: ((line: string) => void) | undefined;
}

export interface T3PstackUpdateResult {
  mirrorDir: string;
  commit: string;
  skillPath: string;
  injected: boolean;
  installStatus: number | null;
  installStdout: string;
  installStderr: string;
}

const DEFAULT_UPSTREAM_URL = "https://github.com/chhoumann/t3-pstack.git";

export function defaultT3PstackMirrorDir(): string {
  return path.join(homedir(), ".local", "share", "pstack-compiler", "t3-pstack-src");
}

export function pstackSkillBlock(): string {
  return [
    PSTACK_SKILL_BLOCK_START,
    "## Deterministic pstack controller",
    "",
    "When the session exposes `pstack_start` and `pstack_submit` MCP tools, after selecting a playbook call `pstack_start(playbook, task, cwd)` instead of executing that playbook's steps manually. Execute only the step returned by the controller, then call `pstack_submit` with its StepEnvelope JSON and repeat until the controller returns a final result.",
    PSTACK_SKILL_BLOCK_END,
  ].join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function injectPstackSkillBlock(content: string): string {
  const existing = new RegExp(
    `\\n?${escapeRegExp(PSTACK_SKILL_BLOCK_START)}[\\s\\S]*?${escapeRegExp(PSTACK_SKILL_BLOCK_END)}\\n?`,
    "g",
  );
  const stripped = content.replace(existing, "\n").replace(/\n{3,}/g, "\n\n");
  const block = pstackSkillBlock();
  const playbooksHeading = stripped.indexOf("\n## Playbooks");
  if (playbooksHeading >= 0) {
    return `${stripped.slice(0, playbooksHeading + 1)}${block}\n\n${stripped.slice(playbooksHeading + 1)}`;
  }
  return `${stripped.trimEnd()}\n\n${block}\n`;
}

function runGit(mirrorDir: string, args: string[]): string {
  const result = spawnSync("git", ["-C", mirrorDir, ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${(result.stderr ?? result.stdout ?? "").trim()}`,
    );
  }
  return (result.stdout ?? "").trim();
}

export function syncPatchedT3PstackSource(
  options: T3PstackUpdateOptions = {},
): {
  mirrorDir: string;
  commit: string;
  skillPath: string;
  injected: boolean;
} {
  const mirrorDir = path.resolve(options.mirrorDir ?? defaultT3PstackMirrorDir());
  const upstreamUrl = options.upstreamUrl ?? DEFAULT_UPSTREAM_URL;
  const gitDir = path.join(mirrorDir, ".git");
  if (!existsSync(gitDir)) {
    if (existsSync(mirrorDir)) {
      rmSync(mirrorDir, { recursive: true, force: true });
    }
    mkdirSync(path.dirname(mirrorDir), { recursive: true });
    const clone = spawnSync("git", ["clone", "--depth", "1", upstreamUrl, mirrorDir], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 50 * 1024 * 1024,
    });
    if (clone.status !== 0) {
      throw new Error(`git clone failed: ${(clone.stderr ?? clone.stdout ?? "").trim()}`);
    }
    options.log?.(`cloned upstream t3-pstack into ${mirrorDir}`);
  } else {
    runGit(mirrorDir, ["reset", "--hard", "HEAD"]);
    runGit(mirrorDir, ["clean", "-fd"]);
    const remoteUrl = runGit(mirrorDir, ["remote", "get-url", "origin"]);
    if (remoteUrl !== upstreamUrl) {
      runGit(mirrorDir, ["remote", "set-url", "origin", upstreamUrl]);
    }
    const fetched = spawnSync(
      "git",
      ["-C", mirrorDir, "fetch", "--depth", "1", "origin"],
      {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 50 * 1024 * 1024,
      },
    );
    if (fetched.status !== 0) {
      throw new Error(
        `git fetch failed: ${(fetched.stderr ?? fetched.stdout ?? "").trim()}`,
      );
    }
    runGit(mirrorDir, ["reset", "--hard", "FETCH_HEAD"]);
    options.log?.(`updated t3-pstack mirror at ${mirrorDir}`);
  }
  const commit = runGit(mirrorDir, ["rev-parse", "HEAD"]);
  const skillPath = path.join(
    mirrorDir,
    "plugins",
    "pstack",
    "skills",
    "poteto-mode",
    "SKILL.md",
  );
  if (!existsSync(skillPath)) {
    throw new Error(`poteto-mode SKILL.md not found at ${skillPath}`);
  }
  const original = readFileSync(skillPath, "utf8");
  const patched = injectPstackSkillBlock(original);
  if (patched !== original) {
    writeFileSync(skillPath, patched, "utf8");
  }
  return {
    mirrorDir,
    commit,
    skillPath,
    injected: patched !== original || original.includes(PSTACK_SKILL_BLOCK_START),
  };
}

function resolveNodeExecutable(): string {
  const configured = process.env.PSTACK_NODE_EXECUTABLE;
  if (configured !== undefined && configured.trim() !== "") {
    return configured;
  }
  return process.platform === "win32" ? "node.exe" : "node";
}

function installerSourceArg(mirrorDir: string): string {
  const resolved = path.resolve(mirrorDir);
  if (process.platform === "win32" && !resolved.startsWith("\\\\?\\")) {
    return `\\\\?\\${resolved}`;
  }
  return resolved;
}

const T3_PLUGIN_ENABLE_FLAG = "-c plugins.t3-pstack@t3-pstack.enabled=true";
const T3_PLUGIN_ENABLE_PATTERN =
  /(?:^|\s)(?:-c|--config)(?:\s+|=)["']?plugins\."?t3-pstack@t3-pstack"?\.enabled=(true|false)["']?(?=\s|$)/g;

function hasCodexPluginEnabled(args: string): boolean {
  const matches = [...args.matchAll(T3_PLUGIN_ENABLE_PATTERN)];
  return matches.at(-1)?.[1] === "true";
}

function t3UserSettingsPath(): string {
  const t3Home = process.env.T3CODE_HOME?.trim()
    ? path.resolve(process.env.T3CODE_HOME.trim())
    : path.join(homedir(), ".t3");
  return path.join(t3Home, "userdata", "settings.json");
}

export function setCodexPstackPluginEnabled(content: string, enabled: boolean): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const headers = [
    '[plugins."t3-pstack@t3-pstack"]',
    "[plugins.'t3-pstack@t3-pstack']",
  ];
  const start = lines.findIndex((line) => headers.includes(line.trim()));
  if (start === -1) {
    let base = content;
    if (base.length > 0 && !base.endsWith("\n")) base += eol;
    if (base.length > 0) base += eol;
    return `${base}[plugins."t3-pstack@t3-pstack"]${eol}enabled = ${enabled}${eol}`;
  }
  for (let index = start + 1; index < lines.length; index += 1) {
    const trimmed = lines[index]?.trim() ?? "";
    if (trimmed.startsWith("[")) break;
    if (/^enabled\s*=/.test(trimmed)) {
      lines[index] = `enabled = ${enabled}`;
      return lines.join(eol);
    }
  }
  lines.splice(start + 1, 0, `enabled = ${enabled}`);
  return lines.join(eol);
}

function enableCodexPluginForAllHomes(log: ((line: string) => void) | undefined): void {
  for (const codexHome of codexHomesToReset()) {
    const configPath = path.join(codexHome, "config.toml");
    if (!existsSync(configPath)) continue;
    try {
      const content = readFileSync(configPath, "utf8");
      if (!content.includes("t3-pstack")) continue;
      const updated = setCodexPstackPluginEnabled(content, true);
      if (updated === content) continue;
      writeFileSync(configPath, updated, "utf8");
      log?.(
        `enabled the Codex t3-pstack plugin in ${configPath} so providers whose launch arguments are rewritten still load it`,
      );
    } catch {
      continue;
    }
  }
}

export function patchT3SettingsForCodexPlugin(settingsPath: string): {
  changed: boolean;
  instances: string[];
} {
  if (!existsSync(settingsPath)) {
    return { changed: false, instances: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return { changed: false, instances: [] };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { changed: false, instances: [] };
  }
  const root = parsed as { providerInstances?: Record<string, unknown> };
  const instances = root.providerInstances ?? {};
  const changedInstances: string[] = [];
  for (const [id, rawInstance] of Object.entries(instances)) {
    if (rawInstance === null || typeof rawInstance !== "object" || Array.isArray(rawInstance)) {
      continue;
    }
    const instance = rawInstance as {
      driver?: unknown;
      config?: { launchArgs?: unknown; setupMode?: unknown };
      environment?: Array<{ name?: unknown; value?: unknown; sensitive?: unknown; valueRedacted?: unknown }>;
    };
    if (instance.driver !== "codex" || instance.config?.setupMode === "managed") {
      continue;
    }
    const environment = Array.isArray(instance.environment) ? instance.environment : [];
    const override = [...environment]
      .reverse()
      .find((entry) => entry.name === "T3CODE_CODEX_LAUNCH_ARGS");
    if (override !== undefined) {
      if (
        typeof override.value !== "string" ||
        override.sensitive === true ||
        override.valueRedacted === true ||
        hasCodexPluginEnabled(override.value)
      ) {
        continue;
      }
      override.value = `${override.value.trim()} ${T3_PLUGIN_ENABLE_FLAG}`.trim();
      changedInstances.push(id);
      continue;
    }
    instance.config ??= {};
    const current = typeof instance.config.launchArgs === "string" ? instance.config.launchArgs : "";
    if (hasCodexPluginEnabled(current)) {
      continue;
    }
    instance.config.launchArgs = `${current.trim()} ${T3_PLUGIN_ENABLE_FLAG}`.trim();
    changedInstances.push(id);
  }
  if (changedInstances.length === 0) {
    return { changed: false, instances: [] };
  }
  const temporary = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(root, null, 2)}\n`, "utf8");
  renameSync(temporary, settingsPath);
  return { changed: true, instances: changedInstances };
}

function resolveConfiguredPath(value: string): string {
  if (value.startsWith("~")) {
    return path.resolve(homedir(), value.slice(1).replace(/^[\\/]+/, ""));
  }
  return path.resolve(value);
}

function codexHomesToReset(): string[] {
  const homes = new Set<string>();
  homes.add(path.join(homedir(), ".codex"));
  const envHome = process.env.CODEX_HOME;
  if (envHome !== undefined && envHome.trim() !== "") {
    homes.add(resolveConfiguredPath(envHome.trim()));
  }
  const settingsPath = t3UserSettingsPath();
  try {
    if (existsSync(settingsPath)) {
      const settings: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (settings !== null && typeof settings === "object") {
        const instances = (settings as { providerInstances?: Record<string, unknown> }).providerInstances ?? {};
        for (const instance of Object.values(instances)) {
          if (instance === null || typeof instance !== "object") continue;
          const record = instance as {
            driver?: unknown;
            config?: { homePath?: unknown; binaryPath?: unknown };
            environment?: Array<{ name?: unknown; value?: unknown; sensitive?: unknown; valueRedacted?: unknown }>;
          };
          if (record.driver !== "codex") continue;
          const homePath = record.config?.homePath;
          if (typeof homePath === "string" && homePath.trim() !== "") {
            homes.add(resolveConfiguredPath(homePath.trim()));
          }
          for (const variable of record.environment ?? []) {
            if (variable.name === "CODEX_HOME" && typeof variable.value === "string" && variable.value.trim() !== "" && variable.sensitive !== true && variable.valueRedacted !== true) {
              homes.add(resolveConfiguredPath(variable.value.trim()));
            }
          }
        }
      }
    }
  } catch {
    return [...homes];
  }
  return [...homes];
}

function resetCodexMarketplaceForLocalSource(log: ((line: string) => void) | undefined): void {
  for (const codexHome of codexHomesToReset()) {
    const configPath = path.join(codexHome, "config.toml");
    if (!existsSync(configPath)) continue;
    try {
      if (!readFileSync(configPath, "utf8").includes("t3-pstack")) continue;
      const result = spawnSync(
        "codex",
        ["plugin", "marketplace", "remove", "t3-pstack"],
        {
          env: { ...process.env, CODEX_HOME: codexHome },
          encoding: "utf8",
          shell: process.platform === "win32",
          windowsHide: true,
          timeout: 30_000,
        },
      );
      if (result.status === 0) {
        log?.(`removed existing Codex t3-pstack marketplace in ${codexHome} so it can be re-added from the local overlay`);
      }
    } catch {
      continue;
    }
  }
}

export function runT3PstackInstaller(
  mirrorDir: string,
  installerArgs: string[] = [],
): { status: number | null; stdout: string; stderr: string; timedOut: boolean } {
  const installerPath = path.join(mirrorDir, "tools", "install.mjs");
  if (!existsSync(installerPath)) {
    throw new Error(`t3-pstack installer not found at ${installerPath}`);
  }
  const runnerPath = fileURLToPath(
    new URL("./t3-pstack-installer-runner.mjs", import.meta.url),
  );
  const result = spawnSync(
    resolveNodeExecutable(),
    [runnerPath, installerPath, "update", "--source", installerSourceArg(mirrorDir), ...installerArgs],
    {
      cwd: mirrorDir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 50 * 1024 * 1024,
      timeout: 600_000,
    },
  );
  const timedOut = result.error !== undefined && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  if (result.error !== undefined && !timedOut) {
    throw new Error(`failed to start t3-pstack installer with ${resolveNodeExecutable()}: ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut,
  };
}

export function updateT3PstackWithOverlay(
  options: T3PstackUpdateOptions = {},
): T3PstackUpdateResult {
  const synced = syncPatchedT3PstackSource(options);
  let installStatus: number | null = null;
  let installStdout = "";
  let installStderr = "";
  if (options.install !== false) {
    options.log?.("preparing T3 Codex provider launch arguments...");
    const settingsPatch = patchT3SettingsForCodexPlugin(t3UserSettingsPath());
    if (settingsPatch.changed) {
      options.log?.(
        `added the t3-pstack enable flag to T3 Codex launch arguments: ${settingsPatch.instances.join(", ")}`,
      );
    }
    options.log?.("preparing Codex marketplace for local overlay source...");
    resetCodexMarketplaceForLocalSource(options.log);
    options.log?.("running upstream t3-pstack installer with --source mirror...");
    const installed = runT3PstackInstaller(synced.mirrorDir, options.installerArgs);
    installStatus = installed.status;
    installStdout = installed.stdout;
    installStderr = installed.stderr;
    if (installed.timedOut) {
      throw new Error("t3-pstack installer timed out after 600s");
    }
    if (installed.status !== 0) {
      throw new Error(
        `t3-pstack installer failed with status ${String(installed.status)}: ${installed.stderr.trim() || installed.stdout.trim()}`,
      );
    }
    enableCodexPluginForAllHomes(options.log);
  }
  return {
    ...synced,
    installStatus,
    installStdout,
    installStderr,
  };
}
