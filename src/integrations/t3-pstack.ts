import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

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

export function runT3PstackInstaller(
  mirrorDir: string,
  installerArgs: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
  const installerPath = path.join(mirrorDir, "tools", "install.mjs");
  if (!existsSync(installerPath)) {
    throw new Error(`t3-pstack installer not found at ${installerPath}`);
  }
  const result = spawnSync(
    process.execPath,
    [installerPath, "update", "--source", mirrorDir, ...installerArgs],
    {
      cwd: mirrorDir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 50 * 1024 * 1024,
    },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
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
    const installed = runT3PstackInstaller(synced.mirrorDir, options.installerArgs);
    installStatus = installed.status;
    installStdout = installed.stdout;
    installStderr = installed.stderr;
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
