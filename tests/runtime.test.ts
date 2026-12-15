import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CompiledPlaybook, CompiledStep, LinkedPrinciple } from "../src/codegen/emit.ts";
import {
  runPlaybook,
  runShellCommand,
  type HarnessRequest,
  type HarnessResponse,
  type RunPlaybookResult,
} from "../src/runtime/engine.ts";
import {
  bindPstackRouter,
  bindToT3Workflow,
  parsePstackModelSheet,
  parseT3ModelTarget,
  probeT3FormatCapabilities,
  resolvePstackModelTarget,
} from "../src/runtime/t3-adapter.ts";
import type {
  HarnessRole,
  ShellGate,
  StepEnvelope,
  StepKind,
  StepStatus,
} from "../src/ir/schema.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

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
  const dir = mkdtempSync(path.join(tmpdir(), "pstack-runtime-test-"));
  tempDirs.push(dir);
  runGit(dir, ["init", "-q"]);
  runGit(dir, ["config", "user.email", "runtime-test@example.invalid"]);
  runGit(dir, ["config", "user.name", "Runtime Test"]);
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
    upstreamCommit: "test-commit",
    generatedAt: "2026-01-01T00:00:00.000Z",
    id,
    sourcePath: `playbooks/${id}.md`,
    sha256: "test-sha",
    triggerDescription: "test playbook",
    entryStepId: steps[0]?.id ?? "missing",
    steps,
  };
}

function effectToken(marker: unknown): Generator<unknown, unknown, unknown> {
  return (function* () {
    return yield marker;
  })();
}

async function driveGenerator(
  generator: Generator<unknown, unknown, unknown>,
  resolve: (marker: unknown) => unknown | Promise<unknown>,
): Promise<unknown> {
  let input: unknown = undefined;
  for (;;) {
    const next = generator.next(input);
    if (next.done) {
      return next.value;
    }
    input = await resolve(next.value);
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface NativeMarker {
  kind: "agent" | "ask" | "tryPromise";
  name?: string;
  options?: Record<string, unknown>;
  promiseOptions?: { try?: () => Promise<unknown> };
}

async function withPatchedGlobals<T>(
  patch: Record<string, unknown>,
  action: () => Promise<T> | T,
): Promise<T> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, {
      had: Object.prototype.hasOwnProperty.call(globals, key),
      value: globals[key],
    });
    if (value === undefined) {
      delete globals[key];
    } else {
      globals[key] = value;
    }
  }
  try {
    return await action();
  } finally {
    for (const [key, entry] of saved) {
      if (entry.had) {
        globals[key] = entry.value;
      } else {
        delete globals[key];
      }
    }
  }
}

function envelopeJson(
  status: StepStatus,
  overrides?: {
    skipReason?: string;
    summary?: string;
    artifacts?: Record<string, unknown>;
    findings?: string[];
  },
): string {
  const envelope: StepEnvelope = {
    status,
    summary: overrides?.summary ?? `${status} summary`,
    artifacts: overrides?.artifacts ?? {},
    findings: overrides?.findings ?? [],
  };
  if (overrides?.skipReason !== undefined) {
    envelope.skipReason = overrides.skipReason;
  }
  return JSON.stringify(envelope);
}

function passWithCommand(commandField: string, command: string): string {
  return JSON.stringify({
    status: "PASS",
    summary: "command submitted",
    artifacts: { [commandField]: command },
    findings: [],
  } satisfies StepEnvelope);
}

describe("runPlaybook runtime boundaries and gates", () => {
  test("read_only reverts modified and newly created files with GATE_REJECTED", async () => {
    const repo = createRepo();
    const trackedPath = path.join(repo, "tracked.txt");
    const newFilePath = path.join(repo, "new-file.txt");
    const playbook = makePlaybook("read-only-lock", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);

    const result = await runPlaybook({
      playbook,
      task: "inspect",
      cwd: repo,
      dispatchers: {
        investigator: () => {
          writeFileSync(trackedPath, "hacked\n", "utf8");
          writeFileSync(newFilePath, "created\n", "utf8");
          return envelopeJson("PASS");
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(result.trace).toHaveLength(1);
    expect(result.trace[0]?.status).toBe("GATE_REJECTED");
    expect(result.trace[0]?.gateRejection).toContain("unauthorized working tree change");
    expect(readFileSync(trackedPath, "utf8")).toBe("base\n");
    expect(existsSync(newFilePath)).toBe(false);
  });

  test("cross_review reverts changes with GATE_REJECTED", async () => {
    const repo = createRepo();
    const trackedPath = path.join(repo, "tracked.txt");
    const playbook = makePlaybook("cross-review-lock", [
      makeStep({ id: "review", kind: "cross_review", harnessRole: "reviewer" }),
    ]);

    const result = await runPlaybook({
      playbook,
      task: "review",
      cwd: repo,
      dispatchers: {
        reviewer: () => {
          writeFileSync(trackedPath, "review edit\n", "utf8");
          writeFileSync(path.join(repo, "review-note.txt"), "note\n", "utf8");
          return envelopeJson("PASS");
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(result.trace[0]?.status).toBe("GATE_REJECTED");
    expect(readFileSync(trackedPath, "utf8")).toBe("base\n");
    expect(existsSync(path.join(repo, "review-note.txt"))).toBe(false);
  });

  test("rejects SKIP on non-skippable steps", async () => {
    const repo = createRepo();
    const playbook = makePlaybook("mandatory", [
      makeStep({ id: "write", kind: "write", harnessRole: "implementer", skippable: false }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "do work",
      cwd: repo,
      dispatchers: {
        implementer: () => envelopeJson("SKIP", { skipReason: "not needed" }),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(result.trace[0]?.status).toBe("GATE_REJECTED");
    expect(result.trace[0]?.gateRejection).toContain("not skippable");
  });

  test("rejects SKIP without skipReason and accepts skippable SKIP with reason", async () => {
    const repo = createRepo();
    const missingReasonPlaybook = makePlaybook("skip-reason", [
      makeStep({ id: "optional", kind: "write", harnessRole: "implementer", skippable: true }),
    ]);
    const rejected = await runPlaybook({
      playbook: missingReasonPlaybook,
      task: "optional work",
      cwd: repo,
      dispatchers: {
        implementer: () =>
          JSON.stringify({
            status: "SKIP",
            summary: "skipped",
            artifacts: {},
            findings: [],
          }),
      },
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe("GATE_REJECTED");
    expect(rejected.trace[0]?.gateRejection).toContain("skipReason");

    const accepted = await runPlaybook({
      playbook: missingReasonPlaybook,
      task: "optional work",
      cwd: repo,
      dispatchers: {
        implementer: () =>
          envelopeJson("SKIP", { skipReason: "already satisfied", artifacts: { cached: true } }),
      },
    });
    expect(accepted.ok).toBe(true);
    expect(accepted.trace[0]?.status).toBe("SKIP");
    const artifactPath = path.join(repo, ".pstack-state", "skip-reason", "optional.json");
    expect(existsSync(artifactPath)).toBe(true);
    const stored = JSON.parse(readFileSync(artifactPath, "utf8")) as StepEnvelope;
    expect(stored.status).toBe("SKIP");
    expect(stored.skipReason).toBe("already satisfied");
  });

  test("rejects responses outside the JSON envelope", async () => {
    const repo = createRepo();
    const playbook = makePlaybook("envelope", [
      makeStep({ id: "write", kind: "write", harnessRole: "implementer" }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "do work",
      cwd: repo,
      dispatchers: {
        implementer: () => `Here is my answer:\n${envelopeJson("PASS")}`,
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(result.trace[0]?.status).toBe("GATE_REJECTED");
  });

  test("shell_verify strictly enforces expectExit zero and non_zero", async () => {
    const repo = createRepo();
    const cases: Array<{
      expectExit: "zero" | "non_zero";
      command: string;
      ok: boolean;
    }> = [
      { expectExit: "non_zero", command: "exit 1", ok: true },
      { expectExit: "non_zero", command: "exit 0", ok: false },
      { expectExit: "zero", command: "exit 0", ok: true },
      { expectExit: "zero", command: "exit 1", ok: false },
    ];
    for (const [index, testCase] of cases.entries()) {
      const playbook = makePlaybook(`shell-${index}`, [
        makeStep({
          id: "verify",
          kind: "shell_verify",
          harnessRole: "verifier",
          shellGate: { expectExit: testCase.expectExit, commandField: "proof", timeoutMs: 5000 },
        }),
      ]);
      const result = await runPlaybook({
        playbook,
        task: "verify",
        cwd: repo,
        dispatchers: {
          verifier: () => passWithCommand("proof", testCase.command),
        },
      });
      expect(result.ok).toBe(testCase.ok);
      if (testCase.ok) {
        expect(result.trace[0]?.status).toBe("PASS");
        expect(result.trace[0]?.shellExitCode).toBeDefined();
      } else {
        expect(result.error?.code).toBe("GATE_REJECTED");
        expect(result.trace[0]?.status).toBe("GATE_REJECTED");
        expect(result.trace[0]?.gateRejection).toContain("shell gate failed");
      }
    }
  });

  test("fails closed when retry limit is reached", async () => {
    const repo = createRepo();
    const playbook = makePlaybook("retry-limit", [
      makeStep({
        id: "loop",
        kind: "write",
        harnessRole: "implementer",
        nextOnFail: "loop",
        maxRetries: 1,
      }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "retry",
      cwd: repo,
      dispatchers: {
        implementer: () => envelopeJson("FAIL", { summary: "not yet" }),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("MAX_RETRIES_EXCEEDED");
    expect(result.transitions).toBe(2);
    expect(result.trace).toHaveLength(2);
    expect(result.trace.map((entry) => entry.attempt)).toEqual([1, 2]);
  });

  test("retries gate rejection with fresh request containing only last rejection", async () => {
    const repo = createRepo();
    const trackedPath = path.join(repo, "tracked.txt");
    const requests: HarnessRequest[] = [];
    const playbook = makePlaybook("gate-retry", [
      makeStep({
        id: "inspect",
        kind: "read_only",
        harnessRole: "investigator",
        nextOnFail: "inspect",
        maxRetries: 1,
      }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "inspect",
      cwd: repo,
      dispatchers: {
        investigator: (request: HarnessRequest): HarnessResponse => {
          requests.push(request);
          if (request.attempt === 1) {
            writeFileSync(trackedPath, "hacked\n", "utf8");
          }
          return envelopeJson("PASS");
        },
      },
    });
    expect(result.ok).toBe(true);
    expect(result.transitions).toBe(2);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.lastGateRejection).toBeNull();
    expect(requests[1]?.lastGateRejection).toContain("unauthorized working tree change");
    expect(readFileSync(trackedPath, "utf8")).toBe("base\n");
  });

  test("fails closed when maxTotalTransitions is exceeded", async () => {
    const repo = createRepo();
    const playbook = makePlaybook("transition-limit", [
      makeStep({ id: "one", kind: "write", harnessRole: "implementer", nextOnPass: "two" }),
      makeStep({ id: "two", kind: "write", harnessRole: "implementer", nextOnPass: null }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "transition",
      cwd: repo,
      maxTotalTransitions: 1,
      dispatchers: {
        implementer: () => envelopeJson("PASS"),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("MAX_TRANSITIONS_EXCEEDED");
    expect(result.transitions).toBe(1);
  });

  test("routes roles to distinct dispatchers and passes only previous artifact and linked principles", async () => {
    const repo = createRepo();
    const requests: HarnessRequest[] = [];
    const linkedPrinciple: LinkedPrinciple = {
      id: "principle-static",
      sourcePath: "skills/principle-static/SKILL.md",
      sha256: "abc",
      content: "STATIC PRINCIPLE CONTENT",
    };
    const playbook = makePlaybook("routing", [
      makeStep({
        id: "s1",
        kind: "read_only",
        harnessRole: "investigator",
        nextOnPass: "s2",
        linkedPrinciples: [linkedPrinciple],
      }),
      makeStep({
        id: "s2",
        kind: "cross_review",
        harnessRole: "reviewer",
        nextOnPass: "s3",
        linkedPrinciples: [linkedPrinciple],
      }),
      makeStep({
        id: "s3",
        kind: "write",
        harnessRole: "implementer",
        nextOnPass: null,
      }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "route roles",
      cwd: repo,
      dispatchers: {
        investigator: (request) => {
          requests.push(request);
          return envelopeJson("PASS", { artifacts: { fromS1: true } });
        },
        reviewer: (request) => {
          requests.push(request);
          return envelopeJson("PASS", { artifacts: { fromS2: true } });
        },
        implementer: (request) => {
          requests.push(request);
          return envelopeJson("PASS", { artifacts: { fromS3: true } });
        },
      },
    });
    expect(result.ok).toBe(true);
    expect(requests.map((request) => request.role)).toEqual([
      "investigator",
      "reviewer",
      "implementer",
    ]);
    expect(requests[1]?.instructions).toBe("instructions for s2");
    expect(requests[1]?.previousArtifact?.artifacts.fromS1).toBe(true);
    expect(requests[1]?.previousArtifactPath).toContain(path.join("routing", "s1.json"));
    expect(requests[1]?.principles[0]?.content).toBe("STATIC PRINCIPLE CONTENT");
    expect(requests[2]?.previousArtifact?.artifacts.fromS2).toBe(true);
    expect(requests[2]?.principles).toEqual([]);
    for (const request of requests) {
      expect(request.responseContract).toContain("StepEnvelope");
    }
    expect(existsSync(path.join(repo, ".pstack-state", "routing", "s1.json"))).toBe(true);
    expect(existsSync(path.join(repo, ".pstack-state", "routing", "s2.json"))).toBe(true);
    expect(existsSync(path.join(repo, ".pstack-state", "routing", "s3.json"))).toBe(true);
  });

  test("bindToT3Workflow uses T3.workflow and prefers passed T3 hooks over CLI fallback", async () => {
    const repo = createRepo();
    const playbook = makePlaybook("adapter", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedT3 = globals.T3;
    const savedEffect = globals.Effect;
    const savedSchema = globals.Schema;
    try {
      let capturedName = "";
      let capturedOptions: Record<string, unknown> = {};
      globals.Schema = {
        String: "String",
        optional: (schema: unknown) => ({ optional: schema }),
        Struct: (fields: Record<string, unknown>) => ({ struct: fields }),
      };
      globals.Effect = {
        fn: (body: unknown) => body,
        tryPromise: (options: unknown) => ({ tryPromise: options }),
        fail: (error: unknown) => ({ fail: error }),
      };
      globals.T3 = {
        workflow: (
          name: string,
          options: Record<string, unknown>,
          body: unknown,
        ) => {
          capturedName = name;
          capturedOptions = options;
          return { name, options, body };
        },
      };
      const definition = bindToT3Workflow(playbook, {
        launchAgent: () => envelopeJson("PASS", { summary: "hook executed" }),
        commands: { investigator: "definitely-not-a-real-command --should-not-run" },
      }) as {
        body: (input: unknown) => Generator<unknown, unknown, unknown>;
      };
      expect(capturedName).toBe("pstack-adapter");
      expect(capturedOptions.version).toBe(1);
      const generator = definition.body({ task: "adapter task", cwd: repo });
      const firstYield = generator.next();
      const effectToken = firstYield.value as {
        tryPromise?: { try: () => Promise<RunPlaybookResult> };
      };
      if (effectToken.tryPromise === undefined) {
        throw new Error("expected Effect.tryPromise token");
      }
      const result = await effectToken.tryPromise.try();
      expect(result.ok).toBe(true);
      expect(result.trace[0]?.summary).toBe("hook executed");
    } finally {
      if (savedT3 === undefined) {
        delete globals.T3;
      } else {
        globals.T3 = savedT3;
      }
      if (savedEffect === undefined) {
        delete globals.Effect;
      } else {
        globals.Effect = savedEffect;
      }
      if (savedSchema === undefined) {
        delete globals.Schema;
      } else {
        globals.Schema = savedSchema;
      }
    }
  });

  test("bindToT3Workflow adapts when T3.workflow takes a single options object", async () => {
    const playbook = makePlaybook("format-single", [
      makeStep({ id: "write", kind: "write", harnessRole: "implementer" }),
    ]);
    let receivedSingle: unknown = null;
    const result = await withPatchedGlobals(
      {
        T3: {
          workflow: (...args: unknown[]) => {
            if (args.length === 1 && typeof args[0] === "object" && args[0] !== null) {
              receivedSingle = args[0];
              return { ...(args[0] as Record<string, unknown>) };
            }
            throw new Error("legacy signature not accepted");
          },
        },
        Schema: {
          String: "String",
          optional: (schema: unknown) => ({ optional: schema }),
          Struct: (fields: Record<string, unknown>) => ({ struct: fields }),
        },
        Effect: {
          fn: (body: unknown) => body,
          tryPromise: (options: unknown) => ({ tryPromise: options }),
          fail: (error: unknown) => ({ fail: error }),
        },
      },
      () => {
        const definition = bindToT3Workflow(playbook) as {
          name?: string;
          version?: number;
          body?: unknown;
        };
        expect(definition.name).toBe("pstack-format-single");
        expect(definition.version).toBe(1);
        expect(typeof definition.body).toBe("function");
        expect(typeof receivedSingle).toBe("object");
        return definition;
      },
    );
    expect(result.name).toBe("pstack-format-single");
  });

  test("bindToT3Workflow falls back to a structural workflow definition when factory APIs are absent", async () => {
    const playbook = makePlaybook("format-structural", [
      makeStep({ id: "write", kind: "write", harnessRole: "implementer" }),
    ]);
    const definition = await withPatchedGlobals(
      {
        T3: {},
        Schema: {
          String: "String",
          optional: (schema: unknown) => ({ optional: schema }),
          Struct: (fields: Record<string, unknown>) => ({ struct: fields }),
        },
        Effect: {
          fn: (body: unknown) => body,
          tryPromise: (options: unknown) => ({ tryPromise: options }),
          fail: (error: unknown) => ({ fail: error }),
        },
      },
      () => bindToT3Workflow(playbook) as Record<string, unknown>,
    );
    expect(definition.name).toBe("pstack-format-structural");
    expect(definition.version).toBe(1);
    expect(typeof definition.body).toBe("function");
    expect(Array.isArray(definition.triggers)).toBe(true);
    expect(Array.isArray(definition.resumeAfter)).toBe(true);
    expect(typeof definition.asks).toBe("object");
  });

  test("bindToT3Workflow adapts to Effect.promise when tryPromise is unavailable", async () => {
    const playbook = makePlaybook("format-promise", [
      makeStep({ id: "write", kind: "write", harnessRole: "implementer" }),
    ]);
    await withPatchedGlobals(
      {
        T3: {
          workflow: (name: unknown, options: unknown, body: unknown) => ({ name, options, body }),
        },
        Schema: { Struct: (fields: Record<string, unknown>) => ({ struct: fields }) },
        Effect: {
          fn: (body: unknown) => body,
          promise: (thunk: () => Promise<unknown>) => ({ promise: thunk }),
          fail: (error: unknown) => ({ fail: error }),
        },
      },
      () => {
        const definition = bindToT3Workflow(playbook) as {
          body: (input: unknown) => Generator<unknown, unknown, unknown>;
        };
        const generator = definition.body({ task: "promise variant", cwd: process.cwd() });
        const first = generator.next();
        expect(typeof first.value).toBe("object");
        const token = first.value as { promise?: unknown };
        expect(typeof token.promise).toBe("function");
        return true;
      },
    );
  });

  test("bindToT3Workflow delegates to a custom bindWorkflow hook", async () => {
    const playbook = makePlaybook("format-hook", [
      makeStep({ id: "write", kind: "write", harnessRole: "implementer" }),
    ]);
    const result = await withPatchedGlobals(
      {
        T3: {
          workflow: () => {
            throw new Error("built-in binding must not be called");
          },
        },
      },
      () =>
        bindToT3Workflow(playbook, {
          bindWorkflow: (context) => ({
            customName: context.workflowName,
            stepCount: context.playbook.steps.length,
            runtime: context.capabilities.runtime,
          }),
        }),
    );
    expect(result).toEqual({
      customName: "pstack-format-hook",
      stepCount: 1,
      runtime: "T3",
    });
  });

  test("probeT3FormatCapabilities reports available T3 primitives", async () => {
    const capabilities = await withPatchedGlobals(
      {
        T3: { workflow: () => ({}) },
        Schema: {
          String: "String",
          optional: (schema: unknown) => schema,
          Struct: (fields: Record<string, unknown>) => fields,
        },
        Effect: {
          fn: (body: unknown) => body,
          tryPromise: (options: unknown) => options,
        },
      },
      () => probeT3FormatCapabilities(),
    );
    expect(capabilities.runtime).toBe("T3");
    expect(capabilities.hasWorkflowFunction).toBe(true);
    expect(capabilities.hasEffectFn).toBe(true);
    expect(capabilities.hasEffectTryPromise).toBe(true);
    expect(capabilities.hasSchemaStruct).toBe(true);
  });

  test("probeT3FormatCapabilities recognizes callable namespace globals", async () => {
    const callableT3 = Object.assign(function t3Namespace() {}, {
      workflow: () => ({}),
    });
    const capabilities = await withPatchedGlobals(
      { T3: callableT3 },
      () => probeT3FormatCapabilities(),
    );
    expect(capabilities.runtime).toBe("T3");
    expect(capabilities.hasWorkflowFunction).toBe(true);
  });

  test("read_only reverts ignored file changes with GATE_REJECTED", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo, ".gitignore"), ".env\n*.log\n", "utf8");
    runGit(repo, ["add", ".gitignore"]);
    runGit(repo, ["commit", "-q", "-m", "add ignore rules"]);
    writeFileSync(path.join(repo, ".env"), "before\n", "utf8");
    const playbook = makePlaybook("ignored-lock", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "inspect",
      cwd: repo,
      dispatchers: {
        investigator: () => {
          writeFileSync(path.join(repo, ".env"), "after\n", "utf8");
          writeFileSync(path.join(repo, "debug.log"), "new\n", "utf8");
          return envelopeJson("PASS");
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(readFileSync(path.join(repo, ".env"), "utf8")).toBe("before\n");
    expect(existsSync(path.join(repo, "debug.log"))).toBe(false);
  });

  test("boundary revert replaces symlink without writing outside the repository", async () => {
    const repo = createRepo();
    const outsideDir = mkdtempSync(path.join(tmpdir(), "pstack-outside-"));
    tempDirs.push(outsideDir);
    const outsidePath = path.join(outsideDir, "target.txt");
    writeFileSync(outsidePath, "outside\n", "utf8");
    const probeLink = path.join(repo, ".symlink-probe");
    try {
      symlinkSync(outsidePath, probeLink, "file");
      rmSync(probeLink, { force: true });
    } catch {
      return;
    }
    const dirtyPath = path.join(repo, "dirty.txt");
    writeFileSync(dirtyPath, "before\n", "utf8");
    const playbook = makePlaybook("symlink-lock", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "inspect",
      cwd: repo,
      dispatchers: {
        investigator: () => {
          rmSync(dirtyPath, { force: true });
          symlinkSync(outsidePath, dirtyPath, "file");
          return envelopeJson("PASS");
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(readFileSync(outsidePath, "utf8")).toBe("outside\n");
    expect(lstatSync(dirtyPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(dirtyPath, "utf8")).toBe("before\n");
  });

  test("boundary revert restores a pre-existing dirty file deleted by the harness", async () => {
    const repo = createRepo();
    const trackedPath = path.join(repo, "tracked.txt");
    writeFileSync(trackedPath, "dirty-before\n", "utf8");
    expect(runGit(repo, ["status", "--porcelain"])).toBe("M tracked.txt");
    const playbook = makePlaybook("deleted-dirty-lock", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "inspect",
      cwd: repo,
      dispatchers: {
        investigator: () => {
          rmSync(trackedPath, { recursive: true, force: true });
          return envelopeJson("PASS");
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(readFileSync(trackedPath, "utf8")).toBe("dirty-before\n");
    expect(runGit(repo, ["status", "--porcelain"])).toBe("M tracked.txt");
  });

  test("boundary revert restores pre-existing staged index state", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo, "tracked.txt"), "staged\n", "utf8");
    runGit(repo, ["add", "tracked.txt"]);
    expect(runGit(repo, ["status", "--porcelain"])).toBe("M  tracked.txt");
    const playbook = makePlaybook("staged-lock", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "inspect",
      cwd: repo,
      dispatchers: {
        investigator: () => {
          writeFileSync(path.join(repo, "tracked.txt"), "hacked\n", "utf8");
          return envelopeJson("PASS");
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(readFileSync(path.join(repo, "tracked.txt"), "utf8")).toBe("staged\n");
    expect(runGit(repo, ["status", "--porcelain"])).toBe("M  tracked.txt");
  });

  test("shell gate runner errors fail closed as GATE_REJECTED", async () => {
    const repo = createRepo();
    const playbook = makePlaybook("shell-throw", [
      makeStep({
        id: "verify",
        kind: "shell_verify",
        harnessRole: "verifier",
        shellGate: { expectExit: "zero", commandField: "proof", timeoutMs: 1000 },
      }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "verify",
      cwd: repo,
      dispatchers: { verifier: () => passWithCommand("proof", "exit 0") },
      shellRunner: () => {
        throw new Error("boom");
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(result.trace[0]?.status).toBe("GATE_REJECTED");
    expect(result.trace[0]?.gateRejection).toContain("boom");
  });

  test("runtime rejects unsafe playbook and step ids before touching the filesystem", async () => {
    const repo = createRepo();
    let called = false;
    const playbook = makePlaybook("../escape", [
      makeStep({ id: "step-1", kind: "write", harnessRole: "implementer" }),
    ]);
    const result = await runPlaybook({
      playbook,
      task: "unsafe",
      cwd: repo,
      dispatchers: {
        implementer: () => {
          called = true;
          return envelopeJson("PASS");
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("INVALID_PLAYBOOK");
    expect(called).toBe(false);
    expect(existsSync(path.join(repo, "escape"))).toBe(false);

    const playbook2 = makePlaybook("safe", [
      makeStep({ id: "../escape-step", kind: "write", harnessRole: "implementer" }),
    ]);
    const result2 = await runPlaybook({
      playbook: playbook2,
      task: "unsafe",
      cwd: repo,
      dispatchers: { implementer: () => envelopeJson("PASS") },
    });
    expect(result2.ok).toBe(false);
    expect(result2.error?.code).toBe("INVALID_PLAYBOOK");
  });

  test("runShellCommand resolves promptly when a command times out", async () => {
    const command = process.platform === "win32" ? "Start-Sleep -Seconds 5" : "sleep 5 & wait";
    const started = Date.now();
    const result = await runShellCommand(command, process.cwd(), 150);
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("bindToT3Workflow forwards options env to CLI dispatchers", async () => {
    const repo = createRepo();
    const scriptDir = mkdtempSync(path.join(tmpdir(), "pstack-env-harness-"));
    tempDirs.push(scriptDir);
    const scriptPath = path.join(scriptDir, "harness.mjs");
    writeFileSync(
      scriptPath,
      [
        'let input = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (chunk) => { input += chunk; });',
        'process.stdin.on("end", () => {',
        '  if (process.env.PSTACK_TEST_ENV !== "yes") {',
        '    console.error("missing env");',
        "    process.exit(2);",
        "  }",
        "  process.stdout.write(JSON.stringify({",
        '    status: "PASS", summary: "env ok", artifacts: {}, findings: []',
        "  }));",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    const quote = (value: string): string => `"${value.replace(/"/g, '\\"')}"`;
    const command = `${quote(process.execPath)} ${quote(scriptPath)}`;
    const playbook = makePlaybook("env-check", [
      makeStep({ id: "write", kind: "write", harnessRole: "implementer" }),
    ]);
    const result = await withPatchedGlobals(
      { T3: undefined, t3: undefined, Schema: undefined, Effect: undefined },
      async () => {
        const bound = bindToT3Workflow(playbook, {
          hooks: {},
          env: { PSTACK_IMPLEMENTER_CMD: command, PSTACK_TEST_ENV: "yes" },
        }) as {
          run(input: { task: string; cwd: string }): Promise<RunPlaybookResult>;
        };
        return bound.run({ task: "env", cwd: repo });
      },
    );
    expect(result.ok).toBe(true);
    expect(result.trace[0]?.summary).toBe("env ok");
  });

  test("resolves role models from the setup-pstack model sheet", () => {
    const sheet = parsePstackModelSheet(
      [
        "# pstack model configuration (T3)",
        "# defaults: 3",
        "feature, refactoring: pi/magpie/opencode-go/deepseek-v4.1-flash thinking=max",
        "judgment and prose: magpie/claude-opus-5-5 effort=medium",
        "interrogate reviewers: magpie/claude-opus-5-5 effort=medium, antigravity/gemini-4-neon thought_level=medium",
        "swarm workers: inherit-parent",
        "session hook: on",
      ].join("\n"),
    );
    expect(sheet.get("feature")).toHaveLength(1);
    expect(resolvePstackModelTarget(sheet, "feature", "implementer")).toEqual({
      instanceId: "pi",
      model: "magpie/opencode-go/deepseek-v4.1-flash",
      options: { thinking: "max" },
    });
    expect(resolvePstackModelTarget(sheet, "feature", "reviewer")).toEqual({
      instanceId: "magpie",
      model: "claude-opus-5-5",
      options: { effort: "medium" },
    });
    expect(resolvePstackModelTarget(sheet, "feature", "verifier")).toEqual({
      instanceId: "antigravity",
      model: "gemini-4-neon",
      options: { thought_level: "medium" },
    });
    expect(resolvePstackModelTarget(sheet, "unlisted-playbook", "investigator")).toEqual({
      instanceId: "magpie",
      model: "claude-opus-5-5",
      options: { effort: "medium" },
    });
    expect(parseT3ModelTarget("inherit-parent")).toBeNull();
  });

  test("T3-native workflow uses T3 agent and ask from the UI runtime", async () => {
    const repo = createRepo();
    const calls: NativeMarker[] = [];
    const playbook = makePlaybook("native-ui", [
      makeStep({
        id: "inspect",
        kind: "read_only",
        harnessRole: "investigator",
        nextOnPass: "verify",
        linkedPrinciples: [
          {
            id: "principle-native",
            sourcePath: "skills/principle-native/SKILL.md",
            sha256: "native-sha",
            content: "NATIVE PRINCIPLE CONTENT",
          },
        ],
      }),
      makeStep({
        id: "verify",
        kind: "shell_verify",
        harnessRole: "verifier",
        nextOnPass: "approve",
        shellGate: { expectExit: "zero", commandField: "proof", timeoutMs: 5000 },
      }),
      makeStep({ id: "approve", kind: "human_gate", harnessRole: "verifier" }),
    ]);
    const modelSheetDir = mkdtempSync(path.join(tmpdir(), "pstack-model-sheet-"));
    tempDirs.push(modelSheetDir);
    const modelSheetPath = path.join(modelSheetDir, "models.md");
    writeFileSync(
      modelSheetPath,
      [
        "# defaults: 3",
        "judgment and prose: magpie/claude-opus-5-5 effort=medium",
        "interrogate reviewers: magpie/claude-opus-5-5 effort=medium, antigravity/gemini-4-neon thought_level=medium",
        "",
      ].join("\n"),
      "utf8",
    );
    const previousModelSheet = process.env.PSTACK_MODEL_SHEET;
    process.env.PSTACK_MODEL_SHEET = modelSheetPath;
    try {
    const result = await withPatchedGlobals(
      {
        T3: {
          workflow: (name: unknown, options: unknown, body: unknown) => ({ name, options, body }),
          agent: Object.assign(
            (name: string, options: Record<string, unknown>) => {
              calls.push({ kind: "agent", name, options });
              return effectToken({ kind: "agent", name, options });
            },
            {
              try: (name: string, options: Record<string, unknown>) => {
                calls.push({ kind: "agent", name, options });
                return effectToken({ kind: "agent", name, options });
              },
            },
          ),
          ask: (name: string, options: Record<string, unknown>) => {
            calls.push({ kind: "ask", name, options });
            return effectToken({ kind: "ask", name, options });
          },
        },
        Schema: {
          String: "String",
          optional: (schema: unknown) => ({ optional: schema }),
          Struct: (fields: Record<string, unknown>) => ({ struct: fields }),
        },
        Effect: {
          fn: (body: unknown) => body,
          tryPromise: (options: unknown) => {
            calls.push({ kind: "tryPromise", promiseOptions: options as { try?: () => Promise<unknown> } });
            return effectToken({ kind: "tryPromise", promiseOptions: options as { try?: () => Promise<unknown> } });
          },
          fail: (error: unknown) => error,
        },
      },
      async () => {
        const definition = bindToT3Workflow(playbook) as {
          body: (input: unknown) => Generator<unknown, unknown, unknown>;
        };
        const generator = definition.body({ task: "native task", project: repo });
        return (await driveGenerator(generator, async (marker) => {
          if (!isRecordValue(marker)) {
            throw new Error("unexpected native marker");
          }
          const nativeMarker = marker as unknown as NativeMarker;
          if (nativeMarker.kind === "agent") {
            const name = nativeMarker.name ?? "";
            if (name.startsWith("agent:inspect")) {
              return {
                outcome: "done",
                value: envelopeJson("PASS", { summary: "native inspect pass" }),
              };
            }
            if (name.startsWith("agent:verify")) {
              return {
                outcome: "done",
                value: passWithCommand("proof", "exit 0"),
              };
            }
            throw new Error(`unexpected agent step ${name}`);
          }
          if (nativeMarker.kind === "ask") {
            return { choice: "approve", reason: "native approval" };
          }
          if (nativeMarker.kind === "tryPromise") {
            const thunk = nativeMarker.promiseOptions?.try;
            if (thunk === undefined) {
              throw new Error("missing tryPromise thunk");
            }
            return await thunk();
          }
          throw new Error(`unexpected marker kind ${nativeMarker.kind}`);
        })) as RunPlaybookResult;
      },
    );

    expect(result.ok).toBe(true);
    expect(result.trace.map((entry) => entry.status)).toEqual(["PASS", "PASS", "PASS"]);
    expect(result.trace[1]?.shellExitCode).toBe(0);
    const agentCalls = calls.filter((call) => call.kind === "agent");
    const askCalls = calls.filter((call) => call.kind === "ask");
    expect(agentCalls).toHaveLength(2);
    expect(askCalls).toHaveLength(1);
    expect(agentCalls[0]?.options?.project).toBe(repo);
    expect(String(agentCalls[0]?.options?.brief)).toContain("native task");
    expect(String(agentCalls[0]?.options?.brief)).toContain("NATIVE PRINCIPLE CONTENT");
    expect(String(agentCalls[1]?.options?.brief)).toContain("artifacts.proof");
    expect(agentCalls[0]?.options?.model).toEqual({
      instanceId: "magpie",
      model: "claude-opus-5-5",
      options: { effort: "medium" },
    });
    expect(agentCalls[1]?.options?.model).toEqual({
      instanceId: "antigravity",
      model: "gemini-4-neon",
      options: { thought_level: "medium" },
    });
    expect(askCalls[0]?.options?.choices).toEqual(["approve", "reject"]);
    } finally {
      if (previousModelSheet === undefined) {
        delete process.env.PSTACK_MODEL_SHEET;
      } else {
        process.env.PSTACK_MODEL_SHEET = previousModelSheet;
      }
    }
  });

  test("T3-native router delegates to the playbook selected by poteto-mode", async () => {
    const repo = createRepo();
    const calls: NativeMarker[] = [];
    const featurePlaybook = makePlaybook("feature", [
      makeStep({ id: "implement", kind: "write", harnessRole: "implementer" }),
    ]);
    const bugPlaybook = makePlaybook("bug-fix", [
      makeStep({ id: "fix", kind: "write", harnessRole: "implementer" }),
    ]);
    const result = await withPatchedGlobals(
      {
        T3: {
          workflow: (name: unknown, options: unknown, body: unknown) => ({ name, options, body }),
          agent: Object.assign(
            (name: string, options: Record<string, unknown>) => {
              calls.push({ kind: "agent", name, options });
              return effectToken({ kind: "agent", name, options });
            },
            {
              try: (name: string, options: Record<string, unknown>) => {
                calls.push({ kind: "agent", name, options });
                return effectToken({ kind: "agent", name, options });
              },
            },
          ),
          ask: (name: string, options: Record<string, unknown>) => {
            calls.push({ kind: "ask", name, options });
            return effectToken({ kind: "ask", name, options });
          },
        },
        Schema: {
          String: "String",
          optional: (schema: unknown) => ({ optional: schema }),
          Struct: (fields: Record<string, unknown>) => ({ struct: fields }),
        },
        Effect: {
          fn: (body: unknown) => body,
          tryPromise: (options: unknown) =>
            effectToken({ kind: "tryPromise", promiseOptions: options }),
          fail: (error: unknown) => error,
        },
      },
      async () => {
        const definition = bindPstackRouter([featurePlaybook, bugPlaybook]) as {
          name: string;
          body: (input: unknown) => Generator<unknown, unknown, unknown>;
        };
        expect(definition.name).toBe("pstack");
        const generator = definition.body({ task: "route me", project: repo });
        return (await driveGenerator(generator, (marker) => {
          if (!isRecordValue(marker)) {
            throw new Error("unexpected router marker");
          }
          const nativeMarker = marker as unknown as NativeMarker;
          if (nativeMarker.kind === "agent" && nativeMarker.name === "pstack:route") {
            return {
              outcome: "done",
              value: JSON.stringify({ playbook: "feature", reason: "feature work" }),
            };
          }
          if (nativeMarker.kind === "agent") {
            return { outcome: "done", value: envelopeJson("PASS") };
          }
          throw new Error(`unexpected router marker ${nativeMarker.kind}`);
        })) as RunPlaybookResult;
      },
    );
    expect(result.ok).toBe(true);
    expect(result.playbookId).toBe("feature");
    expect(result.trace.map((entry) => entry.stepId)).toEqual(["implement"]);
    expect(calls.map((call) => call.name)).toEqual(["pstack:route", "agent:implement:1"]);
    expect(String(calls[0]?.options?.brief)).toContain("feature");
    expect(String(calls[0]?.options?.brief)).toContain("bug-fix");
    expect(String(calls[0]?.options?.brief)).toContain("poteto-mode");
  });

  test("T3-native workflow still enforces read_only boundary reverts", async () => {
    const repo = createRepo();
    const trackedPath = path.join(repo, "tracked.txt");
    const playbook = makePlaybook("native-boundary", [
      makeStep({ id: "inspect", kind: "read_only", harnessRole: "investigator" }),
    ]);
    const result = await withPatchedGlobals(
      {
        T3: {
          workflow: (name: unknown, options: unknown, body: unknown) => ({ name, options, body }),
          agent: Object.assign(
            (name: string, options: Record<string, unknown>) =>
              effectToken({ kind: "agent", name, options }),
            {
              try: (name: string, options: Record<string, unknown>) =>
                effectToken({ kind: "agent", name, options }),
            },
          ),
          ask: (name: string, options: Record<string, unknown>) =>
            effectToken({ kind: "ask", name, options }),
        },
        Schema: {
          String: "String",
          optional: (schema: unknown) => ({ optional: schema }),
          Struct: (fields: Record<string, unknown>) => ({ struct: fields }),
        },
        Effect: {
          fn: (body: unknown) => body,
          tryPromise: (options: unknown) =>
            effectToken({ kind: "tryPromise", promiseOptions: options }),
          fail: (error: unknown) => error,
        },
      },
      async () => {
        const definition = bindToT3Workflow(playbook) as {
          body: (input: unknown) => Generator<unknown, unknown, unknown>;
        };
        const generator = definition.body({ task: "native boundary", project: repo });
        return (await driveGenerator(generator, (marker) => {
          if (!isRecordValue(marker) || marker.kind !== "agent") {
            throw new Error("unexpected marker");
          }
          writeFileSync(trackedPath, "native hacked\n", "utf8");
          return { outcome: "done", value: envelopeJson("PASS") };
        })) as RunPlaybookResult;
      },
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("GATE_REJECTED");
    expect(result.trace[0]?.status).toBe("GATE_REJECTED");
    expect(readFileSync(trackedPath, "utf8")).toBe("base\n");
  });

  test("bound execute forwards maxTotalTransitions and onTrace hooks", async () => {
    const repo = createRepo();
    const playbook = makePlaybook("execute-guards", [
      makeStep({
        id: "s1",
        kind: "write",
        harnessRole: "implementer",
        nextOnPass: "s2",
      }),
      makeStep({ id: "s2", kind: "write", harnessRole: "implementer" }),
    ]);
    const traced: string[] = [];
    const result = await withPatchedGlobals(
      { T3: undefined, t3: undefined, Schema: undefined, Effect: undefined },
      async () => {
        const bound = bindToT3Workflow(playbook, {
          hooks: {
            maxTotalTransitions: 1,
            onTrace: (entry) => traced.push(entry.stepId),
            dispatchers: { implementer: () => envelopeJson("PASS") },
          },
        }) as {
          execute(options?: { task?: string; cwd?: string }): Promise<RunPlaybookResult>;
        };
        return bound.execute({ task: "guards", cwd: repo });
      },
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("MAX_TRANSITIONS_EXCEEDED");
    expect(traced).toEqual(["s1"]);
  });
});
