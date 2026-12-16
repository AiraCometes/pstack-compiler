import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const t3Home = process.env.T3CODE_HOME?.trim()
    ? path.resolve(process.env.T3CODE_HOME.trim())
    : path.join(homedir(), ".t3");
  const settingsPath = path.join(t3Home, "userdata", "settings.json");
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
  }
  return {
    ...synced,
    installStatus,
    installStdout,
    installStderr,
  };
}
