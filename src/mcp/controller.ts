import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CompiledPlaybook, CompiledStep } from "../codegen/emit.ts";
import { isSafeIdentifier, type StepEnvelope } from "../ir/schema.ts";
import {
  RESPONSE_CONTRACT,
  captureBoundarySnapshot,
  evaluateShellGateResult,
  finishBoundaryStep,
  persistStepArtifact,
  prepareShellGateCommand,
  runShellCommand,
  validateStepResponse,
  type BoundarySnapshot,
  type GitSnapshot,
  type HarnessResponse,
  type RuntimeFailure,
  type ShellCommandResult,
  type TraceEntry,
} from "../runtime/engine.ts";

export type PstackToolResult = Record<string, unknown>;

export interface PstackControllerOptions {
  playbooks?: CompiledPlaybook[] | undefined;
  compiledDir?: string | undefined;
  stateRoot?: string | undefined;
  maxTotalTransitions?: number | undefined;
  shellRunner?: ((command: string, cwd: string, timeoutMs: number) => Promise<ShellCommandResult>) | undefined;
}

interface StoredBoundaryEntry {
  path: string;
  status: string;
  contentBase64: string | null;
  hash: string | null;
  mode: number | null;
}

interface StoredBoundarySnapshot {
  entries: StoredBoundaryEntry[];
  fingerprint: string;
  rawStatus: string;
  indexContentBase64: string | null;
}

interface StoredRunState {
  runId: string;
  playbookId: string;
  playbook: CompiledPlaybook;
  task: string;
  cwd: string;
  status: "active" | "passed" | "failed";
  currentStepId: string | null;
  currentStepStartedAt: string | null;
  attempts: Record<string, number>;
  transitions: number;
  trace: TraceEntry[];
  artifacts: Record<string, StepEnvelope>;
  previousArtifactPath: string | null;
  lastGateRejection: string | null;
  lastStepId: string | null;
  startedAt: string;
  finishedAt: string | null;
  error?: RuntimeFailure;
  pendingBoundary?: StoredBoundarySnapshot | null;
}

interface StartInput {
  playbook: string;
  task: string;
  cwd: string;
}

interface SubmitInput {
  runId: string;
  envelope?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function serializeBoundary(snapshot: BoundarySnapshot): StoredBoundarySnapshot {
  const entries: StoredBoundaryEntry[] = [];
  for (const [entryPath, entry] of snapshot.entries) {
    entries.push({
      path: entryPath,
      status: entry.status,
      contentBase64: entry.content === null ? null : entry.content.toString("base64"),
      hash: entry.hash,
      mode: entry.mode,
    });
  }
  return {
    entries,
    fingerprint: snapshot.fingerprint,
    rawStatus: snapshot.rawStatus,
    indexContentBase64:
      snapshot.indexContent === null ? null : snapshot.indexContent.toString("base64"),
  };
}

function deserializeBoundary(stored: StoredBoundarySnapshot): BoundarySnapshot {
  const entries = new Map<
    string,
    { status: string; content: Buffer | null; hash: string | null; mode: number | null }
  >();
  for (const entry of stored.entries) {
    entries.set(entry.path, {
      status: entry.status,
      content: entry.contentBase64 === null ? null : Buffer.from(entry.contentBase64, "base64"),
      hash: entry.hash,
      mode: entry.mode ?? null,
    });
  }
  return {
    entries,
    fingerprint: stored.fingerprint,
    rawStatus: stored.rawStatus,
    indexContent: stored.indexContentBase64 === null ? null : Buffer.from(stored.indexContentBase64, "base64"),
  };
}

function isCompiledPlaybook(value: unknown): value is CompiledPlaybook {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.entryStepId === "string" &&
    Array.isArray(value.steps)
  );
}

function resolveCompiledDirs(explicit: string | undefined): string[] {
  if (explicit !== undefined && explicit.trim() !== "") {
    return [path.resolve(explicit)];
  }
  const dirs: string[] = [];
  const envDir = process.env.PSTACK_COMPILED_DIR;
  if (envDir !== undefined && envDir.trim() !== "") {
    dirs.push(path.resolve(envDir));
  }
  dirs.push(path.join(homedir(), ".local", "share", "pstack-compiler", "compiled"));
  dirs.push(path.join(homedir(), ".t3", "workflows"));
  return [...new Set(dirs)];
}

async function loadPlaybooksFromDir(dir: string): Promise<CompiledPlaybook[] | null> {
  const dataPath = path.join(dir, "pstack-internal", "playbooks.ts");
  if (!existsSync(dataPath)) {
    return null;
  }
  const moduleUrl = `${pathToFileURL(dataPath).href}?t=${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const loaded: unknown = await import(moduleUrl);
  const exported = isRecord(loaded) ? loaded.default : undefined;
  if (!Array.isArray(exported) || !exported.every(isCompiledPlaybook)) {
    throw new Error(`${dataPath} does not export a compiled playbook array`);
  }
  return exported;
}

function resolveStateRoot(options: PstackControllerOptions): string {
  if (options.stateRoot !== undefined && options.stateRoot.trim() !== "") {
    return path.resolve(options.stateRoot);
  }
  const envRoot = process.env.PSTACK_STATE_ROOT;
  if (envRoot !== undefined && envRoot.trim() !== "") {
    return path.resolve(envRoot);
  }
  return path.join(homedir(), ".local", "state", "pstack-compiler");
}

function resultError(code: string, message: string): PstackToolResult {
  return { ok: false, error: { code, message } };
}

function stepStatePath(cwd: string, playbookId: string, stepId: string): string {
  return path.join(cwd, ".pstack-state", playbookId, `${stepId}.json`);
}

function guidanceForStep(step: CompiledStep): string {
  const base =
    "Execute only this step, then call pstack_submit with a raw StepEnvelope JSON object. Do not execute any later step before the server returns it. If the instructions reference installed t3-pstack skills, use those skills as written.";
  if (step.kind === "human_gate") {
    return `${base} This is a human gate: present the decision to the user in the chat UI and wait for their explicit answer before submitting PASS or FAIL.`;
  }
  if (step.kind === "read_only" || step.kind === "cross_review") {
    return `${base} This step is ${step.kind}: do not modify, create, or delete any files in the workspace. Unauthorized changes are detected and reverted.`;
  }
  if (step.kind === "shell_verify" && step.shellGate !== undefined) {
    return `${base} Include artifacts.${step.shellGate.commandField} with a shell command that exits ${step.shellGate.expectExit === "zero" ? "0" : "non-zero"} to prove this step.`;
  }
  return base;
}

export class PstackController {
  private readonly injectedPlaybooks: CompiledPlaybook[] | undefined;
  private readonly compiledDir: string | undefined;
  private readonly stateRoot: string;
  private readonly maxTotalTransitions: number;
  private readonly shellRunner: (
    command: string,
    cwd: string,
    timeoutMs: number,
  ) => Promise<ShellCommandResult>;

  constructor(options: PstackControllerOptions = {}) {
    this.injectedPlaybooks = options.playbooks;
    this.compiledDir = options.compiledDir;
    this.stateRoot = resolveStateRoot(options);
    this.maxTotalTransitions = options.maxTotalTransitions ?? 256;
    this.shellRunner = options.shellRunner ?? runShellCommand;
  }

  async loadPlaybooks(): Promise<CompiledPlaybook[]> {
    if (this.injectedPlaybooks !== undefined) {
      return this.injectedPlaybooks;
    }
    for (const dir of resolveCompiledDirs(this.compiledDir)) {
      try {
        const playbooks = await loadPlaybooksFromDir(dir);
        if (playbooks !== null) {
          return playbooks;
        }
      } catch (error) {
        throw new Error(
          `failed to load compiled playbooks from ${dir}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    throw new Error(
      `compiled playbook data was not found; run pstack-compiler compile --out <dir> and set PSTACK_COMPILED_DIR (checked: ${resolveCompiledDirs(this.compiledDir).join(", ")})`,
    );
  }

  async listPlaybooks(): Promise<PstackToolResult> {
    try {
      const playbooks = await this.loadPlaybooks();
      return {
        ok: true,
        playbooks: playbooks.map((playbook) => ({
          id: playbook.id,
          triggerDescription: playbook.triggerDescription,
          entryStepId: playbook.entryStepId,
          stepCount: playbook.steps.length,
        })),
      };
    } catch (error) {
      return resultError(
        "PLAYBOOK_DATA_UNAVAILABLE",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private stateDir(): string {
    return path.join(this.stateRoot, "runs");
  }

  private stateFile(runId: string): string {
    return path.join(this.stateDir(), `${runId}.json`);
  }

  private saveState(state: StoredRunState): void {
    mkdirSync(this.stateDir(), { recursive: true });
    const target = this.stateFile(state.runId);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  private loadState(runId: string): StoredRunState | null {
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) {
      return null;
    }
    const filePath = this.stateFile(runId);
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (!isRecord(parsed) || parsed.runId !== runId || !isCompiledPlaybook(parsed.playbook)) {
        return null;
      }
      return parsed as unknown as StoredRunState;
    } catch {
      return null;
    }
  }

  private finishRun(state: StoredRunState, failure?: RuntimeFailure): PstackToolResult {
    state.status = failure === undefined ? "passed" : "failed";
    state.finishedAt = new Date().toISOString();
    state.currentStepId = null;
    state.currentStepStartedAt = null;
    state.pendingBoundary = null;
    if (failure !== undefined) {
      state.error = failure;
    } else {
      delete state.error;
    }
    this.saveState(state);
    const result: PstackToolResult = {
      done: true,
      ok: failure === undefined,
      runId: state.runId,
      playbookId: state.playbookId,
      status: state.status,
      finalStepId: state.lastStepId,
      transitions: state.transitions,
      trace: state.trace,
      artifacts: state.artifacts,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
    };
    if (failure !== undefined) {
      result.error = failure;
    }
    return result;
  }

  private saveAndBuildStepPayload(
    state: StoredRunState,
    playbook: CompiledPlaybook,
    step: CompiledStep,
    attempt: number,
  ): PstackToolResult {
    const artifactPath = stepStatePath(state.cwd, playbook.id, step.id);
    let previousArtifact: StepEnvelope | null = null;
    if (state.previousArtifactPath !== null && existsSync(state.previousArtifactPath)) {
      try {
        previousArtifact = JSON.parse(
          readFileSync(state.previousArtifactPath, "utf8"),
        ) as StepEnvelope;
      } catch {
        previousArtifact = null;
      }
    }
    this.saveState(state);
    return {
      done: false,
      ok: true,
      runId: state.runId,
      playbookId: playbook.id,
      step: {
        id: step.id,
        title: step.title,
        kind: step.kind,
        harnessRole: step.harnessRole,
        instructions: step.instructions,
        requiredPrinciples: step.requiredPrinciples,
        principles: step.linkedPrinciples,
        skippable: step.skippable,
        ...(step.shellGate === undefined ? {} : { shellGate: step.shellGate }),
        artifactPath,
        attempt,
      },
      previousArtifact,
      lastGateRejection: state.lastGateRejection,
      responseContract: RESPONSE_CONTRACT,
      guidance: guidanceForStep(step),
    };
  }

  private async advanceTo(
    state: StoredRunState,
    playbook: CompiledPlaybook,
    initialStepId: string | null,
  ): Promise<PstackToolResult> {
    let nextStepId = initialStepId;
    for (;;) {
      if (nextStepId === null) {
        return this.finishRun(state);
      }
      const step = playbook.steps.find((candidate) => candidate.id === nextStepId);
      if (step === undefined) {
        return this.finishRun(state, {
          code: "INVALID_TRANSITION",
          message: `step ${nextStepId} does not exist in playbook ${playbook.id}`,
          stepId: nextStepId,
        });
      }
      if (state.transitions >= this.maxTotalTransitions) {
        return this.finishRun(state, {
          code: "MAX_TRANSITIONS_EXCEEDED",
          message: `playbook ${playbook.id} exceeded maxTotalTransitions=${this.maxTotalTransitions}`,
          stepId: step.id,
          ...(state.lastGateRejection === null ? {} : { gateRejection: state.lastGateRejection }),
        });
      }
      const usedAttempts = state.attempts[step.id] ?? 0;
      if (usedAttempts >= step.maxRetries + 1) {
        return this.finishRun(state, {
          code: "MAX_RETRIES_EXCEEDED",
          message: `step ${step.id} exceeded maxRetries=${step.maxRetries}`,
          stepId: step.id,
          ...(state.lastGateRejection === null ? {} : { gateRejection: state.lastGateRejection }),
        });
      }
      const attempt = usedAttempts + 1;
      state.attempts[step.id] = attempt;
      state.transitions += 1;
      state.lastStepId = step.id;
      state.currentStepId = step.id;
      state.currentStepStartedAt = new Date().toISOString();

      if (step.kind === "read_only" || step.kind === "cross_review") {
        const snapshot = captureBoundarySnapshot(state.cwd);
        if (!snapshot.ok) {
          const reason = `cannot enforce ${step.kind} boundary: ${snapshot.error}`;
          const finishedAt = new Date().toISOString();
          const entry: TraceEntry = {
            stepId: step.id,
            title: step.title,
            kind: step.kind,
            role: step.harnessRole,
            attempt,
            status: "GATE_REJECTED",
            gateRejection: reason,
            startedAt: state.currentStepStartedAt,
            finishedAt,
          };
          state.trace.push(entry);
          state.lastGateRejection = reason;
          state.currentStepId = null;
          state.pendingBoundary = null;
          if (step.nextOnFail === null) {
            return this.finishRun(state, {
              code: "GATE_REJECTED",
              message: reason,
              stepId: step.id,
              gateRejection: reason,
            });
          }
          nextStepId = step.nextOnFail;
          continue;
        }
        state.pendingBoundary = serializeBoundary(snapshot.snapshot);
      } else {
        state.pendingBoundary = null;
      }
      return this.saveAndBuildStepPayload(state, playbook, step, attempt);
    }
  }

  async start(input: StartInput): Promise<PstackToolResult> {
    if (
      typeof input.playbook !== "string" ||
      input.playbook.trim() === "" ||
      typeof input.task !== "string" ||
      input.task.trim() === "" ||
      typeof input.cwd !== "string" ||
      input.cwd.trim() === ""
    ) {
      return resultError("INVALID_ARGUMENTS", "pstack_start requires playbook, task and cwd");
    }
    if (!isSafeIdentifier(input.playbook)) {
      return resultError("INVALID_PLAYBOOK", `unsafe playbook id: ${input.playbook}`);
    }
    const cwd = path.resolve(input.cwd);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      return resultError("INVALID_ARGUMENTS", `cwd is not a directory: ${cwd}`);
    }
    let playbooks: CompiledPlaybook[];
    try {
      playbooks = await this.loadPlaybooks();
    } catch (error) {
      return resultError(
        "PLAYBOOK_DATA_UNAVAILABLE",
        error instanceof Error ? error.message : String(error),
      );
    }
    const playbook = playbooks.find((candidate) => candidate.id === input.playbook);
    if (playbook === undefined) {
      return resultError(
        "UNKNOWN_PLAYBOOK",
        `playbook ${input.playbook} is not in the compiled playbook set`,
      );
    }
    if (playbook.steps.length === 0) {
      return resultError("INVALID_PLAYBOOK", `playbook ${playbook.id} has no steps`);
    }
    for (const step of playbook.steps) {
      if (!isSafeIdentifier(step.id)) {
        return resultError(
          "INVALID_PLAYBOOK",
          `step id ${JSON.stringify(step.id)} is not path-safe`,
        );
      }
    }
    const runId = randomUUID();
    const state: StoredRunState = {
      runId,
      playbookId: playbook.id,
      playbook,
      task: input.task,
      cwd,
      status: "active",
      currentStepId: null,
      currentStepStartedAt: null,
      attempts: {},
      transitions: 0,
      trace: [],
      artifacts: {},
      previousArtifactPath: null,
      lastGateRejection: null,
      lastStepId: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      pendingBoundary: null,
    };
    return this.advanceTo(state, playbook, playbook.entryStepId);
  }

  private buildEnvelopeFromArgs(input: SubmitInput): unknown {
    if (input.envelope !== undefined) {
      return input.envelope;
    }
    if (typeof input.status === "string") {
      const envelope: Record<string, unknown> = {
        status: input.status,
        summary: typeof input.summary === "string" ? input.summary : "",
        artifacts: isRecord(input.artifacts) ? input.artifacts : {},
        findings: Array.isArray(input.findings) ? input.findings : [],
      };
      if (typeof input.skipReason === "string") {
        envelope.skipReason = input.skipReason;
      }
      return envelope;
    }
    return undefined;
  }

  async submit(input: SubmitInput): Promise<PstackToolResult> {
    if (typeof input.runId !== "string" || input.runId.trim() === "") {
      return resultError("INVALID_ARGUMENTS", "pstack_submit requires runId");
    }
    if (!/^[A-Za-z0-9_-]+$/.test(input.runId)) {
      return resultError("RUN_NOT_FOUND", `pstack run ${input.runId} was not found`);
    }
    mkdirSync(this.stateDir(), { recursive: true });
    const lockPath = path.join(this.stateDir(), `${input.runId}.lock`);
    let lockFd: number;
    try {
      lockFd = openSync(lockPath, "wx");
    } catch {
      return resultError("RUN_BUSY", `pstack run ${input.runId} is already being updated`);
    }
    try {
      return await this.submitLocked(input);
    } finally {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      rmSync(lockPath, { force: true });
    }
  }

  private async submitLocked(input: SubmitInput): Promise<PstackToolResult> {
    const state = this.loadState(input.runId);
    if (state === null) {
      return resultError("RUN_NOT_FOUND", `pstack run ${input.runId} was not found`);
    }
    if (state.status !== "active" || state.currentStepId === null) {
      const result: PstackToolResult = {
        done: true,
        ok: state.status === "passed",
        runId: state.runId,
        playbookId: state.playbookId,
        status: state.status,
        finalStepId: state.lastStepId,
        transitions: state.transitions,
        trace: state.trace,
        artifacts: state.artifacts,
        startedAt: state.startedAt,
        finishedAt: state.finishedAt,
      };
      if (state.error !== undefined) {
        result.error = state.error;
      }
      return result;
    }
    const playbook = state.playbook;
    if (!isSafeIdentifier(playbook.id)) {
      return resultError("INVALID_PLAYBOOK", "stored playbook id is not path-safe");
    }
    const step = playbook.steps.find((candidate) => candidate.id === state.currentStepId);
    if (step === undefined) {
      return resultError("INVALID_TRANSITION", `current step ${state.currentStepId} is missing`);
    }
    if (!isSafeIdentifier(step.id)) {
      return resultError("INVALID_PLAYBOOK", "stored step id is not path-safe");
    }
    const attempt = state.attempts[step.id] ?? 1;
    const startedAt = state.currentStepStartedAt ?? new Date().toISOString();
    let gateRejection: string | null = null;
    let envelope: StepEnvelope | null = null;
    let shellExitCode: number | null | undefined = undefined;

    const requiresBoundaryLock = step.kind === "read_only" || step.kind === "cross_review";
    if (requiresBoundaryLock) {
      if (state.pendingBoundary === null || state.pendingBoundary === undefined) {
        gateRejection = `boundary snapshot missing for ${step.kind} step ${step.id}`;
      } else {
        const snapshot = deserializeBoundary(state.pendingBoundary);
        state.pendingBoundary = null;
        const boundary = finishBoundaryStep(state.cwd, snapshot);
        if (!boundary.ok) {
          gateRejection = `boundary gate failed for ${step.kind} step ${step.id}: ${boundary.error}`;
        }
      }
    }

    if (gateRejection === null) {
      const rawEnvelope = this.buildEnvelopeFromArgs(input);
      if (rawEnvelope === undefined) {
        gateRejection = "pstack_submit requires an envelope object or raw JSON string";
      } else {
        const validation = validateStepResponse(step, rawEnvelope as HarnessResponse);
        if (!validation.ok) {
          gateRejection = validation.error;
        } else {
          envelope = validation.envelope;
        }
      }
    }

    if (
      gateRejection === null &&
      envelope !== null &&
      envelope.status === "PASS" &&
      step.kind === "shell_verify"
    ) {
      const prepared = prepareShellGateCommand(step, envelope);
      if (!prepared.ok) {
        gateRejection = prepared.error;
      } else {
        let shellResult: ShellCommandResult | null = null;
        try {
          shellResult = await this.shellRunner(
            prepared.command,
            state.cwd,
            prepared.gate.timeoutMs,
          );
        } catch (error) {
          shellExitCode = null;
          const reason = error instanceof Error ? error.message : String(error);
          gateRejection = `shell gate execution failed for ${step.id}: ${reason}`;
        }
        if (shellResult !== null) {
          shellExitCode = shellResult.exitCode;
          const evaluation = evaluateShellGateResult(step, prepared.gate, shellResult);
          if (!evaluation.ok) {
            gateRejection = evaluation.error;
          }
        }
      }
    }

    state.currentStepId = null;
    state.currentStepStartedAt = null;
    state.pendingBoundary = null;

    if (gateRejection !== null) {
      const entry: TraceEntry = {
        stepId: step.id,
        title: step.title,
        kind: step.kind,
        role: step.harnessRole,
        attempt,
        status: "GATE_REJECTED",
        gateRejection,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
      if (shellExitCode !== undefined) {
        entry.shellExitCode = shellExitCode;
      }
      state.trace.push(entry);
      state.lastGateRejection = gateRejection;
      if (step.nextOnFail === null) {
        return this.finishRun(state, {
          code: "GATE_REJECTED",
          message: gateRejection,
          stepId: step.id,
          gateRejection,
        });
      }
      return this.advanceTo(state, playbook, step.nextOnFail);
    }

    if (envelope === null) {
      return this.finishRun(state, {
        code: "GATE_REJECTED",
        message: "step completed without a validated envelope",
        stepId: step.id,
      });
    }

    const persistedPath = persistStepArtifact(state.cwd, playbook.id, step.id, envelope);
    state.artifacts[step.id] = envelope;
    state.previousArtifactPath = persistedPath;
    state.lastGateRejection = null;
    const entry: TraceEntry = {
      stepId: step.id,
      title: step.title,
      kind: step.kind,
      role: step.harnessRole,
      attempt,
      status: envelope.status,
      summary: envelope.summary,
      envelope,
      artifactPath: persistedPath,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
    if (shellExitCode !== undefined) {
      entry.shellExitCode = shellExitCode;
    }
    state.trace.push(entry);

    if (envelope.status === "FAIL") {
      if (step.nextOnFail === null) {
        return this.finishRun(state, {
          code: "STEP_FAILED",
          message: envelope.summary || `step ${step.id} returned FAIL`,
          stepId: step.id,
        });
      }
      return this.advanceTo(state, playbook, step.nextOnFail);
    }
    if (step.nextOnPass === null) {
      return this.finishRun(state);
    }
    return this.advanceTo(state, playbook, step.nextOnPass);
  }

  async status(input: { runId: string }): Promise<PstackToolResult> {
    if (typeof input.runId !== "string" || input.runId.trim() === "") {
      return resultError("INVALID_ARGUMENTS", "pstack_status requires runId");
    }
    const state = this.loadState(input.runId);
    if (state === null) {
      return resultError("RUN_NOT_FOUND", `pstack run ${input.runId} was not found`);
    }
    if (state.status !== "active" || state.currentStepId === null) {
      const result: PstackToolResult = {
        done: true,
        ok: state.status === "passed",
        runId: state.runId,
        playbookId: state.playbookId,
        status: state.status,
        finalStepId: state.lastStepId,
        transitions: state.transitions,
        trace: state.trace,
        artifacts: state.artifacts,
        startedAt: state.startedAt,
        finishedAt: state.finishedAt,
      };
      if (state.error !== undefined) {
        result.error = state.error;
      }
      return result;
    }
    const playbook = state.playbook;
    const step = playbook.steps.find((candidate) => candidate.id === state.currentStepId);
    if (step === undefined) {
      return resultError("INVALID_TRANSITION", "current playbook step is missing");
    }
    if (!isSafeIdentifier(playbook.id) || !isSafeIdentifier(step.id)) {
      return resultError("INVALID_PLAYBOOK", "stored playbook or step id is not path-safe");
    }
    const attempt = state.attempts[step.id] ?? 1;
    const artifactPath = stepStatePath(state.cwd, playbook.id, step.id);
    let previousArtifact: StepEnvelope | null = null;
    if (state.previousArtifactPath !== null && existsSync(state.previousArtifactPath)) {
      try {
        previousArtifact = JSON.parse(
          readFileSync(state.previousArtifactPath, "utf8"),
        ) as StepEnvelope;
      } catch {
        previousArtifact = null;
      }
    }
    return {
      done: false,
      ok: true,
      runId: state.runId,
      playbookId: playbook.id,
      step: {
        id: step.id,
        title: step.title,
        kind: step.kind,
        harnessRole: step.harnessRole,
        instructions: step.instructions,
        requiredPrinciples: step.requiredPrinciples,
        principles: step.linkedPrinciples,
        skippable: step.skippable,
        ...(step.shellGate === undefined ? {} : { shellGate: step.shellGate }),
        artifactPath,
        attempt,
      },
      previousArtifact,
      lastGateRejection: state.lastGateRejection,
      responseContract: RESPONSE_CONTRACT,
      guidance: guidanceForStep(step),
    };
  }
}

export function isCompiledPlaybookArray(value: unknown): value is CompiledPlaybook[] {
  return Array.isArray(value) && value.every(isCompiledPlaybook);
}
