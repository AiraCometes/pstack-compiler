import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CompiledPlaybook, CompiledStep, LinkedPrinciple } from "../src/codegen/emit.ts";
import { extractIRDeterministicFallback } from "../src/compiler/extract.ts";
import { verifyIR } from "../src/compiler/verify.ts";
import type { HarnessRole, ShellGate, StepKind } from "../src/ir/schema.ts";
import { PstackController } from "../src/mcp/controller.ts";
import {
  callPstackTool,
  handleMcpMessage,
  PSTACK_MCP_TOOLS,
} from "../src/mcp/server.ts";
import { scanUpstream } from "../src/parser/markdown.ts";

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

function createRepo(): string {
  const dir = makeTempDir("pstack-mcp-repo-");
  runGit(dir, ["init", "-q"]);
  runGit(dir, ["config", "user.email", "mcp-test@example.invalid"]);
  runGit(dir, ["config", "user.name", "MCP Test"]);
  runGit(dir, ["config", "commit.gpgsign", "false"]);
  runGit(dir, ["config", "core.autocrlf", "false"]);
  writeFileSync(path.join(dir, "tracked.txt"), "base\n", "utf8");
  runGit(dir, ["add", "tracked.txt"]);
  runGit(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

interface StepConfig {
  id: string;
  kind: StepKind;
  harnessRole: HarnessRole;
  title?: string;
  instructions?: string;
  requiredPrinciples?: string[];
  skippable?: boolean;
  shellGate?: ShellGate;
  nextOnPass?: string | null;
  nextOnFail?: string | null;
  maxRetries?: number;
  linkedPrinciples?: LinkedPrinciple[];
}

function makeStep(config: StepConfig): CompiledStep {
  const step: CompiledStep = {
    id: config.id,
    title: config.title ?? config.id,
    sourceAnchor: `test#${config.id}`,
    kind: config.kind,
    harnessRole: config.harnessRole,
    instructions: config.instructions ?? `instructions for ${config.id}`,
    requiredPrinciples: config.requiredPrinciples ?? [],
    skippable: config.skippable ?? false,
    nextOnPass: config.nextOnPass ?? null,
    nextOnFail: config.nextOnFail ?? null,
    maxRetries: config.maxRetries ?? 0,
    linkedPrinciples: config.linkedPrinciples ?? [],
  };
  if (config.shellGate !== undefined) {
    step.shellGate = config.shellGate;
  }
  return step;
}

function makePlaybook(id: string, steps: CompiledStep[]): CompiledPlaybook {
  return {
    schemaVersion: "1.0",
    upstreamCommit: "mcp-test",
    generatedAt: "2026-01-01T00:00:00.000Z",
    id,
    sourcePath: `playbooks/${id}.md`,
    sha256: "sha",
    triggerDescription: `${id} playbook`,
    entryStepId: steps[0]?.id ?? "missing",
    steps,
  };
}

function pass(summary = "ok"): Record<string, unknown> {
  return { status: "PASS", summary, artifacts: {}, findings: [] };
}

function makeController(playbooks: CompiledPlaybook[], stateRoot: string): PstackController {
  return new PstackController({ playbooks, stateRoot });
}

describe("pstack MCP deterministic controller", () => {
  test("lists compiled playbooks and starts a step-by-step run", async () => {
    const repo = createRepo();
    const stateRoot = makeTempDir("pstack-mcp-state-");
    const playbook = makePlaybook("feature", [
      makeStep({
        id: "write",
        kind: "write",
        harnessRole: "implementer",
        nextOnPass: "verify",
        linkedPrinciples: [
          {
            id: "principle-prove-it-works",
            sourcePath: "skills/principle-prove-it-works/SKILL.md",
            sha256: "p",
            content: "PROVE IT WORKS CONTENT",
          },
        ],
      }),
      makeStep({
        id: "verify",
        kind: "shell_verify",
        harnessRole: "verifier",
        shellGate: { expectExit: "zero", commandField: "proof", timeoutMs: 5000 },
      }),
    ]);
    const controller = makeController([playbook], stateRoot);
    const listed = await controller.listPlaybooks();
    expect(listed.ok).toBe(true);
    expect((listed.playbooks as Array<{ id: string }>)[0]?.id).toBe("feature");

    const started = await controller.start({
      playbook: "feature",
      task: "implement feature",
      cwd: repo,
    });
    expect(started.done).toBe(false);
    const step1 = started.step as Record<string, unknown>;
    expect(step1.id).toBe("write");
    expect(String(step1.instructions)).toContain("instructions for write");
    const principles = step1.principles as LinkedPrinciple[];
    expect(principles[0]?.content).toBe("PROVE IT WORKS CONTENT");
    const verifyStep = playbook.steps[1];
    if (verifyStep !== undefined) {
      verifyStep.id = "mutated-after-start";
    }

    const submitted1 = await controller.submit({ runId: String(started.runId), envelope: pass() });
    expect(submitted1.done).toBe(false);
    expect((submitted1.step as Record<string, unknown>).id).toBe("verify");
    expect((submitted1.previousArtifact as Record<string, unknown>).status).toBe("PASS");
    expect(submitted1.step).toMatchObject({
      shellGate: { expectExit: "zero", commandField: "proof" },
    });

    const submitted2 = await controller.submit({
      runId: String(started.runId),
      envelope: {
        status: "PASS",
        summary: "verified",
        artifacts: { proof: "exit 0" },
        findings: [],
      },
    });
    expect(submitted2.done).toBe(true);
    expect(submitted2.ok).toBe(true);
    expect(submitted2.trace as unknown[]).toHaveLength(2);
    expect(existsSync(path.join(repo, ".pstack-state", "feature", "write.json"))).toBe(true);
    expect(existsSync(path.join(repo, ".pstack-state", "feature", "verify.json"))).toBe(true);
  });

  test("read_only step reverts unauthorized changes and returns GATE_REJECTED", async () => {
    const repo = createRepo();
    const stateRoot = makeTempDir("pstack-mcp-state-");
    const trackedPath = path.join(repo, "tracked.txt");
    const playbook = makePlaybook("investigation", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const controller = makeController([playbook], stateRoot);
    const started = await controller.start({
      playbook: "investigation",
      task: "inspect only",
      cwd: repo,
    });
    writeFileSync(trackedPath, "hacked\n", "utf8");
    const submitted = await controller.submit({
      runId: String(started.runId),
      envelope: pass("claimed pass"),
    });
    expect(submitted.done).toBe(true);
    expect(submitted.ok).toBe(false);
    expect((submitted.error as { code: string }).code).toBe("GATE_REJECTED");
    expect(readFileSync(trackedPath, "utf8")).toBe("base\n");
    expect((submitted.trace as Array<{ status: string }>)[0]?.status).toBe("GATE_REJECTED");
  });

  test("retries gate rejection on self-loop and clears after valid submission", async () => {
    const repo = createRepo();
    const stateRoot = makeTempDir("pstack-mcp-state-");
    const trackedPath = path.join(repo, "tracked.txt");
    const playbook = makePlaybook("retry-readonly", [
      makeStep({
        id: "inspect",
        kind: "read_only",
        harnessRole: "investigator",
        nextOnFail: "inspect",
        maxRetries: 1,
      }),
    ]);
    const controller = makeController([playbook], stateRoot);
    const started = await controller.start({ playbook: "retry-readonly", task: "t", cwd: repo });
    writeFileSync(trackedPath, "hacked\n", "utf8");
    const rejected = await controller.submit({
      runId: String(started.runId),
      envelope: pass(),
    });
    expect(rejected.done).toBe(false);
    const retryStep = rejected.step as Record<string, unknown>;
    expect(retryStep.id).toBe("inspect");
    expect(retryStep.attempt).toBe(2);
    expect(String(rejected.lastGateRejection)).toContain("boundary gate failed");
    expect(readFileSync(trackedPath, "utf8")).toBe("base\n");
    const passed = await controller.submit({
      runId: String(started.runId),
      envelope: pass("clean"),
    });
    expect(passed.done).toBe(true);
    expect(passed.ok).toBe(true);
  });

  test("shell_verify rejects wrong exit codes and accepts expected exit codes", async () => {
    const repo = createRepo();
    const stateRoot = makeTempDir("pstack-mcp-state-");
    const notFoundBook = makePlaybook("not-found", [
      makeStep({
        id: "repro",
        kind: "shell_verify",
        harnessRole: "verifier",
        shellGate: { expectExit: "non_zero", commandField: "command", timeoutMs: 5000 },
      }),
    ]);
    const notFoundController = new PstackController({
      playbooks: [notFoundBook],
      stateRoot,
      shellRunner: async () => ({ exitCode: 127, stdout: "", stderr: "not found", timedOut: false }),
    });
    const notFoundStart = await notFoundController.start({
      playbook: "not-found",
      task: "t",
      cwd: repo,
    });
    const notFoundSubmit = await notFoundController.submit({
      runId: String(notFoundStart.runId),
      envelope: {
        status: "PASS",
        summary: "bad command",
        artifacts: { command: "definitely-missing" },
        findings: [],
      },
    });
    expect(notFoundSubmit.ok).toBe(false);
    expect((notFoundSubmit.error as { code: string }).code).toBe("GATE_REJECTED");
    const playbook = makePlaybook("bug-fix", [
      makeStep({
        id: "repro",
        kind: "shell_verify",
        harnessRole: "verifier",
        shellGate: { expectExit: "non_zero", commandField: "command", timeoutMs: 5000 },
        nextOnPass: "verify",
      }),
      makeStep({
        id: "verify",
        kind: "shell_verify",
        harnessRole: "verifier",
        shellGate: { expectExit: "zero", commandField: "proof", timeoutMs: 5000 },
      }),
    ]);
    const controller = makeController([playbook], stateRoot);
    const started = await controller.start({ playbook: "bug-fix", task: "fix bug", cwd: repo });
    const wrongRepro = await controller.submit({
      runId: String(started.runId),
      envelope: {
        status: "PASS",
        summary: "bad command",
        artifacts: { command: "exit 0" },
        findings: [],
      },
    });
    expect(wrongRepro.ok).toBe(false);
    expect((wrongRepro.error as { code: string }).code).toBe("GATE_REJECTED");

    const started2 = await controller.start({ playbook: "bug-fix", task: "fix bug", cwd: repo });
    const goodRepro = await controller.submit({
      runId: String(started2.runId),
      envelope: {
        status: "PASS",
        summary: "reproduced",
        artifacts: { command: "exit 1" },
        findings: [],
      },
    });
    expect(goodRepro.done).toBe(false);
    const badVerify = await controller.submit({
      runId: String(started2.runId),
      envelope: {
        status: "PASS",
        summary: "bad verify",
        artifacts: { proof: "exit 1" },
        findings: [],
      },
    });
    expect(badVerify.ok).toBe(false);
    expect((badVerify.error as { code: string }).code).toBe("GATE_REJECTED");
  });

  test("enforces SKIP validation and human_gate outcomes", async () => {
    const repo = createRepo();
    const stateRoot = makeTempDir("pstack-mcp-state-");
    const nonSkippable = makePlaybook("mandatory", [
      makeStep({ id: "work", kind: "write", harnessRole: "implementer", skippable: false }),
    ]);
    const controller = makeController([nonSkippable], stateRoot);
    const started = await controller.start({ playbook: "mandatory", task: "t", cwd: repo });
    const skip = await controller.submit({
      runId: String(started.runId),
      envelope: { status: "SKIP", skipReason: "no", summary: "skip", artifacts: {}, findings: [] },
    });
    expect(skip.ok).toBe(false);
    expect((skip.error as { code: string }).code).toBe("GATE_REJECTED");

    const skippable = makePlaybook("optional", [
      makeStep({ id: "work", kind: "write", harnessRole: "implementer", skippable: true }),
    ]);
    const controller2 = makeController([skippable], stateRoot);
    const started2 = await controller2.start({ playbook: "optional", task: "t", cwd: repo });
    const missingReason = await controller2.submit({
      runId: String(started2.runId),
      envelope: { status: "SKIP", summary: "skip", artifacts: {}, findings: [] },
    });
    expect(missingReason.ok).toBe(false);
    const started3 = await controller2.start({ playbook: "optional", task: "t", cwd: repo });
    const goodSkip = await controller2.submit({
      runId: String(started3.runId),
      envelope: {
        status: "SKIP",
        skipReason: "already done",
        summary: "skip",
        artifacts: {},
        findings: [],
      },
    });
    expect(goodSkip.ok).toBe(true);

    const human = makePlaybook("human", [
      makeStep({ id: "approve", kind: "human_gate", harnessRole: "verifier" }),
    ]);
    const controller3 = makeController([human], stateRoot);
    const started4 = await controller3.start({ playbook: "human", task: "t", cwd: repo });
    expect(String(started4.guidance)).toContain("user");
    const rejected = await controller3.submit({
      runId: String(started4.runId),
      envelope: { status: "FAIL", summary: "user rejected", artifacts: {}, findings: [] },
    });
    expect(rejected.ok).toBe(false);
    expect((rejected.error as { code: string }).code).toBe("STEP_FAILED");
    const started5 = await controller3.start({ playbook: "human", task: "t", cwd: repo });
    const approved = await controller3.submit({
      runId: String(started5.runId),
      envelope: { status: "PASS", summary: "user approved", artifacts: {}, findings: [] },
    });
    expect(approved.ok).toBe(true);
  });

  test("enforces retry, transition limits, and persists boundary snapshots across controllers", async () => {
    const repo = createRepo();
    const stateRoot = makeTempDir("pstack-mcp-state-");
    const trackedPath = path.join(repo, "tracked.txt");
    const retryPlaybook = makePlaybook("retry", [
      makeStep({
        id: "work",
        kind: "write",
        harnessRole: "implementer",
        nextOnFail: "work",
        maxRetries: 1,
      }),
    ]);
    const controller = makeController([retryPlaybook], stateRoot);
    const started = await controller.start({ playbook: "retry", task: "t", cwd: repo });
    const failed1 = await controller.submit({
      runId: String(started.runId),
      envelope: { status: "FAIL", summary: "first", artifacts: {}, findings: [] },
    });
    expect(failed1.done).toBe(false);
    const failed2 = await controller.submit({
      runId: String(started.runId),
      envelope: { status: "FAIL", summary: "second", artifacts: {}, findings: [] },
    });
    expect(failed2.ok).toBe(false);
    expect((failed2.error as { code: string }).code).toBe("MAX_RETRIES_EXCEEDED");

    const transitionPlaybook = makePlaybook("transitions", [
      makeStep({ id: "one", kind: "write", harnessRole: "implementer", nextOnPass: "two" }),
      makeStep({ id: "two", kind: "write", harnessRole: "implementer" }),
    ]);
    const transitionController = new PstackController({
      playbooks: [transitionPlaybook],
      stateRoot,
      maxTotalTransitions: 1,
    });
    const startedT = await transitionController.start({
      playbook: "transitions",
      task: "t",
      cwd: repo,
    });
    const failT = await transitionController.submit({
      runId: String(startedT.runId),
      envelope: pass(),
    });
    expect(failT.ok).toBe(false);
    expect((failT.error as { code: string }).code).toBe("MAX_TRANSITIONS_EXCEEDED");

    const readonlyPlaybook = makePlaybook("persist", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const controllerA = new PstackController({ playbooks: [readonlyPlaybook], stateRoot });
    const startedP = await controllerA.start({ playbook: "persist", task: "t", cwd: repo });
    const controllerB = new PstackController({ playbooks: [readonlyPlaybook], stateRoot });
    writeFileSync(trackedPath, "changed\n", "utf8");
    const resultP = await controllerB.submit({
      runId: String(startedP.runId),
      envelope: pass(),
    });
    expect(resultP.ok).toBe(false);
    expect(readFileSync(trackedPath, "utf8")).toBe("base\n");
  });

  test("MCP JSON-RPC transport exposes tools and returns tool results", async () => {
    const repo = createRepo();
    const stateRoot = makeTempDir("pstack-mcp-state-");
    const playbook = makePlaybook("investigation", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const controller = makeController([playbook], stateRoot);
    const init = await handleMcpMessage(controller, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect((init as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe(
      "pstack-compiler",
    );
    const unsupportedInit = await handleMcpMessage(controller, {
      jsonrpc: "2.0",
      id: 11,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    });
    expect((unsupportedInit as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      "2025-06-18",
    );
    const list = await handleMcpMessage(controller, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const listedTools = (list as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(listedTools.map((tool) => tool.name)).toEqual(
      PSTACK_MCP_TOOLS.map((tool) => tool.name),
    );
    const startCall = await handleMcpMessage(controller, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "pstack_start",
        arguments: { playbook: "investigation", task: "look", cwd: repo },
      },
    });
    const startResult = startCall as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    const parsed = JSON.parse(startResult.result.content[0]?.text ?? "{}") as Record<string, unknown>;
    expect(parsed.done).toBe(false);
    expect(startResult.result.isError).toBe(false);

    const direct = await callPstackTool(controller, "pstack_list_playbooks", {});
    expect(direct.isError).toBe(false);
    expect(direct.result.ok).toBe(true);
  });

  test("deterministic fallback handles numbered, bullet, and verification/reproduction use cases", () => {
    const root = makeTempDir("pstack-guide-usecases-");
    const write = (relativePath: string, content: string): void => {
      const filePath = path.join(root, ...relativePath.split("/"));
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content, "utf8");
    };
    write(
      "skills/principle-prove-it-works/SKILL.md",
      "---\nname: principle-prove-it-works\n---\n# Prove It Works\n\nProve the change on the real artifact.\n",
    );
    write(
      "skills/poteto-mode/playbooks/bug-fix.md",
      [
        "### Bug fix",
        "",
        "1. Reproduce it yourself on the matching surface.",
        "2. Verify on the same surface.",
        "",
      ].join("\n"),
    );
    write(
      "skills/poteto-mode/playbooks/babysit.md",
      [
        "### Babysit",
        "",
        "- Declare the mode and clear one PR at a time.",
        "- Owner approval is a wait. Babysitting never authorizes merging.",
        "",
      ].join("\n"),
    );
    write(
      "skills/poteto-mode/playbooks/opening-a-pr.md",
      [
        "### Opening a PR",
        "",
        "Work from a git worktree off trunk. Run `/deslop` before commit. Title and body headings include Verification.",
        "",
      ].join("\n"),
    );
    const inventory = scanUpstream(root);
    const ir = extractIRDeterministicFallback(inventory);
    expect(verifyIR(ir, inventory)).toEqual([]);

    const bugFix = ir.playbooks.find((playbook) => playbook.id === "bug-fix");
    expect(bugFix?.steps.map((step) => step.kind)).toEqual(["shell_verify", "shell_verify"]);
    expect(bugFix?.steps[0]?.shellGate?.expectExit).toBe("non_zero");
    expect(bugFix?.steps[1]?.shellGate?.expectExit).toBe("zero");

    const babysit = ir.playbooks.find((playbook) => playbook.id === "babysit");
    expect(babysit?.steps.length).toBe(2);
    expect(babysit?.steps[1]?.kind).toBe("human_gate");

    const opening = ir.playbooks.find((playbook) => playbook.id === "opening-a-pr");
    expect(opening?.steps).toHaveLength(1);
    expect(opening?.steps[0]?.kind).toBe("write");
  });
});
