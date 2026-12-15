import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractIRWithAgent } from "../src/compiler/extract.ts";
import { scanUpstream } from "../src/parser/markdown.ts";
import type { PstackIR } from "../src/ir/schema.ts";
import type { PstackManifest } from "../src/codegen/emit.ts";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliPath = path.join(projectRoot, "src", "cli.ts");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr ?? "").trim()}`);
  }
  return (result.stdout ?? "").trim();
}

function writeFixtureFile(root: string, relativePath: string, content: string): void {
  const filePath = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function createUpstreamFixture(): string {
  const root = makeTempDir("pstack-upstream-");
  writeFixtureFile(
    root,
    "README.md",
    "# pstack fixture\n\nUpstream fixture for compiler tests.\n",
  );
  writeFixtureFile(
    root,
    "skills/principle-model-the-domain/SKILL.md",
    [
      "---",
      "name: principle-model-the-domain",
      "description: Encode state in a structure.",
      "---",
      "# Model the Domain",
      "",
      "MODEL_DOMAIN_STATIC_SENTINEL: encode state as a typed structure.",
      "",
    ].join("\n"),
  );
  writeFixtureFile(
    root,
    "skills/principle-prove-it-works/SKILL.md",
    [
      "---",
      "name: principle-prove-it-works",
      "description: Prove work on the real artifact.",
      "---",
      "# Prove It Works",
      "",
      "PROVE_IT_STATIC_SENTINEL: prove the change on the real artifact.",
      "",
    ].join("\n"),
  );
  writeFixtureFile(
    root,
    "skills/poteto-mode/playbooks/feature.md",
    [
      "---",
      "description: Build a feature end to end.",
      "---",
      "### Feature",
      "",
      "1. Trace the subsystem using principle-model-the-domain.",
      "2. Implement the feature.",
      "3. Verify the change and prove it works with principle-prove-it-works.",
      "",
    ].join("\n"),
  );
  runGit(root, ["init", "-q"]);
  runGit(root, ["config", "user.email", "fixture@example.invalid"]);
  runGit(root, ["config", "user.name", "Fixture"]);
  runGit(root, ["config", "commit.gpgsign", "false"]);
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-q", "-m", "fixture"]);
  return root;
}

function commandForScript(scriptPath: string): string {
  const quote = (value: string): string => `"${value.replace(/"/g, '\\"')}"`;
  return `${quote(process.execPath)} ${quote(scriptPath)}`;
}

function runCli(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

interface SnapshotEntry {
  path: string;
  type: "file" | "directory";
  content?: string;
  mtimeMs: number;
}

function snapshotDirectory(root: string): SnapshotEntry[] {
  const entries: SnapshotEntry[] = [];
  const visit = (absoluteDir: string, relativeDir: string): void => {
    const names = readdirSync(absoluteDir).sort();
    for (const name of names) {
      const absolutePath = path.join(absoluteDir, name);
      const relativePath = relativeDir === "" ? name : `${relativeDir}/${name}`;
      const stats = lstatSync(absolutePath);
      if (stats.isDirectory()) {
        entries.push({ path: relativePath, type: "directory", mtimeMs: stats.mtimeMs });
        visit(absolutePath, relativePath);
      } else {
        entries.push({
          path: relativePath,
          type: "file",
          content: readFileSync(absolutePath, "utf8"),
          mtimeMs: stats.mtimeMs,
        });
      }
    }
  };
  visit(root, "");
  return entries;
}

describe("pstack-compiler pipeline", () => {
  test("compile deploys atomically, statically links principles, and dry-run passes", () => {
    const upstream = createUpstreamFixture();
    const parent = makeTempDir("pstack-out-parent-");
    const outDir = path.join(parent, "compiled");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, "old.txt"), "old deployment\n", "utf8");

    const compile = runCli(["compile", "--upstream", upstream, "--out", outDir]);
    expect(compile.status, compile.stderr).toBe(0);
    const summary = JSON.parse(compile.stdout) as {
      playbooks: Array<{ id: string; file: string; steps: number }>;
      files: string[];
    };
    expect(summary.playbooks.map((playbook) => playbook.id)).toEqual(["feature"]);
    expect(existsSync(path.join(outDir, "old.txt"))).toBe(false);

    const routerPath = path.join(outDir, "pstack.ts");
    const dataPath = path.join(outDir, "pstack-internal", "playbooks.ts");
    const manifestPath = path.join(outDir, "pstack-manifest.json");
    expect(existsSync(routerPath)).toBe(true);
    expect(existsSync(dataPath)).toBe(true);
    expect(existsSync(manifestPath)).toBe(true);
    expect(existsSync(path.join(outDir, "pstack-feature.ts"))).toBe(false);

    const routerSource = readFileSync(routerPath, "utf8");
    expect(routerSource).toContain("bindPstackRouter");
    const generatedSource = readFileSync(dataPath, "utf8");
    expect(generatedSource).toContain("PROVE_IT_STATIC_SENTINEL");
    expect(generatedSource).toContain("MODEL_DOMAIN_STATIC_SENTINEL");
    expect(generatedSource).not.toContain("readFileSync");

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PstackManifest;
    expect(manifest.playbooks).toHaveLength(1);
    expect(manifest.playbooks[0]?.id).toBe("feature");
    expect(manifest.playbooks[0]?.stepCount).toBe(3);

    const siblings = readdirSync(parent);
    expect(siblings.some((name) => name.includes(".staging-"))).toBe(false);
    expect(siblings.some((name) => name.includes(".pstack-backup-"))).toBe(false);

    const dryRun = runCli(["dry-run", "--out", outDir]);
    expect(dryRun.status, dryRun.stderr).toBe(0);
    const dryRunReport = JSON.parse(dryRun.stdout) as {
      ok: boolean;
      playbooks: Array<{ id: string; ok: boolean; transitions: number }>;
    };
    expect(dryRunReport.ok).toBe(true);
    expect(dryRunReport.playbooks).toHaveLength(1);
    expect(dryRunReport.playbooks[0]?.id).toBe("feature");
    expect(dryRunReport.playbooks[0]?.ok).toBe(true);
  }, 60_000);

  test("verification failure leaves an existing --out directory completely untouched", () => {
    const upstream = createUpstreamFixture();
    const parent = makeTempDir("pstack-out-preserve-");
    const outDir = path.join(parent, "compiled");
    mkdirSync(path.join(outDir, "nested"), { recursive: true });
    writeFileSync(path.join(outDir, "keep.txt"), "precious content\n", "utf8");
    writeFileSync(path.join(outDir, "nested", "keep.json"), '{"keep":true}\n', "utf8");
    const before = snapshotDirectory(outDir);

    const scriptDir = makeTempDir("pstack-fake-agent-");
    const scriptPath = path.join(scriptDir, "missing-playbook.mjs");
    writeFileSync(
      scriptPath,
      [
        'let input = "";',
        "process.stdin.setEncoding(\"utf8\");",
        'process.stdin.on("data", (chunk) => { input += chunk; });',
        'process.stdin.on("end", () => {',
        "  const inventory = JSON.parse(input);",
        "  const principles = inventory.principles.map((principle) => ({",
        "    id: principle.id,",
        '    sourcePath: "forged",',
        '    sha256: "0".repeat(64),',
        '    content: "FORGED CONTENT",',
        "  }));",
        "  process.stdout.write(JSON.stringify({",
        '    schemaVersion: "1.0",',
        '    upstreamCommit: "forged-commit",',
        '    generatedAt: "2026-01-01T00:00:00.000Z",',
        "    principles,",
        "    playbooks: [],",
        "  }));",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const extractor = commandForScript(scriptPath);
    const result = runCli([
      "compile",
      "--upstream",
      upstream,
      "--out",
      outDir,
      "--extractor",
      extractor,
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("MISSING_PLAYBOOK");

    const after = snapshotDirectory(outDir);
    expect(after).toEqual(before);
    const siblings = readdirSync(parent);
    expect(siblings).toEqual(["compiled"]);
  });

  test("agent extractor output is hydrated from the scanner before verification", async () => {
    const upstream = createUpstreamFixture();
    const inventory = scanUpstream(upstream);
    expect(inventory.upstreamCommit).not.toBe("unknown");
    expect(inventory.principles.map((principle) => principle.id)).toEqual([
      "principle-model-the-domain",
      "principle-prove-it-works",
    ]);
    expect(inventory.playbooks.map((playbook) => playbook.id)).toEqual(["feature"]);
    expect(inventory.playbooks[0]?.procedureCount).toBe(3);

    const scriptDir = makeTempDir("pstack-fake-agent-hydrate-");
    const scriptPath = path.join(scriptDir, "hydrate.mjs");
    writeFileSync(
      scriptPath,
      [
        'let input = "";',
        "process.stdin.setEncoding(\"utf8\");",
        'process.stdin.on("data", (chunk) => { input += chunk; });',
        'process.stdin.on("end", () => {',
        "  const inventory = JSON.parse(input);",
        "  const playbook = inventory.playbooks[0];",
        "  const steps = [",
        "    {",
        '      id: "step-1",',
        '      title: "Trace",',
        '      sourceAnchor: "feature#1",',
        '      kind: "read_only",',
        '      harnessRole: "investigator",',
        '      instructions: "Trace.",',
        '      requiredPrinciples: ["principle-model-the-domain"],',
        "      skippable: false,",
        '      nextOnPass: "step-2",',
        "      nextOnFail: null,",
        "      maxRetries: 1,",
        "    },",
        "    {",
        '      id: "step-2",',
        '      title: "Implement",',
        '      sourceAnchor: "feature#2",',
        '      kind: "write",',
        '      harnessRole: "implementer",',
        '      instructions: "Implement.",',
        "      requiredPrinciples: [],",
        "      skippable: false,",
        '      nextOnPass: "step-3",',
        "      nextOnFail: null,",
        "      maxRetries: 1,",
        "    },",
        "    {",
        '      id: "step-3",',
        '      title: "Verify",',
        '      sourceAnchor: "feature#3",',
        '      kind: "shell_verify",',
        '      harnessRole: "verifier",',
        '      instructions: "Verify.",',
        '      requiredPrinciples: ["principle-prove-it-works"],',
        "      skippable: false,",
        '      shellGate: { expectExit: "zero", commandField: "command", timeoutMs: 5000 },',
        "      nextOnPass: null,",
        '      nextOnFail: "step-1",',
        "      maxRetries: 1,",
        "    },",
        "  ];",
        "  process.stdout.write(JSON.stringify({",
        '    schemaVersion: "1.0",',
        '    upstreamCommit: "forged-commit",',
        '    generatedAt: "2026-01-01T00:00:00.000Z",',
        "    principles: inventory.principles.map((principle) => ({",
        "      id: principle.id,",
        '      sourcePath: "forged-path",',
        '      sha256: "forged-sha",',
        '      content: "FORGED CONTENT",',
        "    })),",
        "    playbooks: [{",
        "      id: playbook.id,",
        '      sourcePath: "forged-playbook-path",',
        '      sha256: "forged-playbook-sha",',
        "      triggerDescription: playbook.title,",
        '      entryStepId: "step-1",',
        "      steps,",
        "    }],",
        "  }));",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const ir: PstackIR = await extractIRWithAgent(inventory, {
      extractor: commandForScript(scriptPath),
    });
    expect(ir.upstreamCommit).toBe(inventory.upstreamCommit);
    for (const principle of ir.principles) {
      const source = inventory.principles.find((candidate) => candidate.id === principle.id);
      if (source === undefined) {
        throw new Error(`missing source principle ${principle.id}`);
      }
      expect(principle.sourcePath).toBe(source.path);
      expect(principle.sha256).toBe(source.sha256);
      expect(principle.content).toBe(source.content);
      expect(principle.content).not.toBe("FORGED CONTENT");
    }
    expect(ir.playbooks[0]?.sha256).toBe(inventory.playbooks[0]?.sha256);
  }, 30_000);
});
