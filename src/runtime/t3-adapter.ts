import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  HARNESS_ROLE_VALUES,
  isSafeIdentifier,
  type HarnessRole,
  type StepEnvelope,
} from "../ir/schema.ts";
import type { CompiledPlaybook, CompiledStep } from "../codegen/emit.ts";
import {
  RESPONSE_CONTRACT,
  captureBoundarySnapshot,
  createCliDispatcher,
  evaluateShellGateResult,
  finishBoundaryStep,
  persistStepArtifact,
  prepareShellGateCommand,
  runPlaybook,
  runShellCommand,
  validateStepResponse,
  type BoundarySnapshot,
  type HarnessDispatcher,
  type HarnessRequest,
  type HarnessResponse,
  type RoleDispatchers,
  type RunPlaybookOptions,
  type RunPlaybookResult,
  type RuntimeFailure,
  type ShellCommandResult,
  type TraceEntry,
} from "./engine.ts";

export type { CompiledPlaybook } from "../codegen/emit.ts";

export type T3AgentLauncher = (
  request: HarnessRequest,
) => Promise<HarnessResponse> | HarnessResponse;

export type T3HumanApprovalHook = (
  request: HarnessRequest,
) => Promise<HarnessResponse | boolean> | HarnessResponse | boolean;

export interface T3FormatCapabilities {
  runtime: "T3" | "t3" | "none";
  hasWorkflowFunction: boolean;
  hasDefineWorkflowFunction: boolean;
  hasEffect: boolean;
  hasEffectFn: boolean;
  hasEffectGen: boolean;
  hasEffectTryPromise: boolean;
  hasEffectPromise: boolean;
  hasEffectFail: boolean;
  hasSchema: boolean;
  hasSchemaStruct: boolean;
  hasSchemaString: boolean;
  hasSchemaOptional: boolean;
  hasAgent: boolean;
  hasAgentTry: boolean;
  hasAsk: boolean;
}

export interface T3BindContext {
  playbook: CompiledPlaybook;
  workflowName: string;
  run: (input: BoundPstackWorkflowInput) => Promise<RunPlaybookResult>;
  capabilities: T3FormatCapabilities;
  hooks: T3AdapterHooks;
}

export interface T3AgentModelOption {
  instanceId: string;
  model: string;
  options?: Record<string, string>;
}

export type PstackModelSheet = Map<string, string[]>;

export type T3WorkflowBinder = (context: T3BindContext) => unknown;

export interface T3AdapterHooks {
  launchAgent?: T3AgentLauncher | undefined;
  agent?: T3AgentLauncher | undefined;
  agentLauncher?: T3AgentLauncher | undefined;
  requestHumanApproval?: T3HumanApprovalHook | undefined;
  humanApproval?: T3HumanApprovalHook | undefined;
  humanGate?: T3HumanApprovalHook | undefined;
  approveHuman?: T3HumanApprovalHook | undefined;
  bindWorkflow?: T3WorkflowBinder | undefined;
  dispatchers?: RoleDispatchers | undefined;
  commands?: Partial<Record<HarnessRole, string>> | undefined;
  roleModels?: Partial<Record<HarnessRole, unknown>> | undefined;
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  timeoutMs?: number | undefined;
  maxTotalTransitions?: number | undefined;
  onTrace?: RunPlaybookOptions["onTrace"];
}

export interface BindToT3WorkflowOptions {
  hooks?: T3AdapterHooks | undefined;
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
}

export interface BoundPstackWorkflowInput {
  task: string;
  cwd?: string | undefined;
}

export interface BoundPstackWorkflow {
  name: string;
  version: number;
  playbook: CompiledPlaybook;
  run(input: BoundPstackWorkflowInput): Promise<RunPlaybookResult>;
  execute(options?: Partial<RunPlaybookOptions>): Promise<RunPlaybookResult>;
}

type T3AgentFunction = ((name: string, options: Record<string, unknown>) => unknown) & {
  try?: (name: string, options: Record<string, unknown>) => unknown;
};

interface T3RuntimeGlobal {
  workflow?: (...args: unknown[]) => unknown;
  defineWorkflow?: (...args: unknown[]) => unknown;
  agent?: T3AgentFunction;
  ask?: (name: string, options: Record<string, unknown>) => unknown;
  Schema?: unknown;
  Effect?: unknown;
}

interface EffectRuntimeGlobal {
  fn?: (body: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown;
  gen?: (body: () => Generator<unknown, unknown, unknown>) => unknown;
  tryPromise?: (options: { try: () => Promise<unknown> }) => unknown;
  promise?: (thunk: () => Promise<unknown>) => unknown;
  fail?: (error: unknown) => unknown;
}

interface SchemaRuntimeGlobal {
  Struct?: (fields: Record<string, unknown>) => unknown;
  String?: unknown;
  optional?: (schema: unknown) => unknown;
}

interface ResolvedRuntimeEnvironment {
  t3: T3RuntimeGlobal | undefined;
  runtime: "T3" | "t3" | "none";
  schema: SchemaRuntimeGlobal | undefined;
  effect: EffectRuntimeGlobal | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parsePstackModelSheet(content: string): PstackModelSheet {
  const sheet: PstackModelSheet = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) {
      continue;
    }
    const rolePart = line.slice(0, separator).trim();
    const values = line
      .slice(separator + 1)
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "");
    if (values.length === 0) {
      continue;
    }
    for (const role of rolePart.split(",")) {
      const normalized = role.trim().toLowerCase();
      if (normalized !== "" && normalized !== "session hook") {
        sheet.set(normalized, values);
      }
    }
  }
  return sheet;
}

function modelSheetCandidatePaths(): string[] {
  const candidates: string[] = [];
  const explicit = process.env.PSTACK_MODEL_SHEET;
  if (explicit !== undefined && explicit.trim() !== "") {
    candidates.push(path.resolve(explicit));
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.trim() !== "") {
    candidates.push(path.join(xdg, "t3-pstack", "models.md"));
  }
  candidates.push(path.join(homedir(), ".config", "t3-pstack", "models.md"));
  candidates.push(path.join(homedir(), ".t3", "t3-pstack-models.md"));
  candidates.push(path.join(homedir(), ".claude", "t3-pstack-models.md"));
  candidates.push(path.join(homedir(), ".codex", "t3-pstack-models.md"));
  return [...new Set(candidates)];
}

export function loadPstackModelSheet(): PstackModelSheet | null {
  for (const candidate of modelSheetCandidatePaths()) {
    try {
      if (existsSync(candidate)) {
        return parsePstackModelSheet(readFileSync(candidate, "utf8"));
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function parseT3ModelTarget(entry: string): T3AgentModelOption | null {
  const trimmed = entry.trim();
  if (trimmed === "" || trimmed === "inherit-parent" || trimmed === "auto") {
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0) {
    return null;
  }
  const instanceId = trimmed.slice(0, slash);
  const remainder = trimmed.slice(slash + 1).trim();
  const tokens = remainder.split(/\s+/);
  const model = tokens.shift();
  if (model === undefined || model === "") {
    return null;
  }
  const options: Record<string, string> = {};
  for (const token of tokens) {
    const equals = token.indexOf("=");
    if (equals > 0) {
      options[token.slice(0, equals)] = token.slice(equals + 1);
    }
  }
  const parsed: T3AgentModelOption = { instanceId, model };
  if (Object.keys(options).length > 0) {
    parsed.options = options;
  }
  return parsed;
}

export function resolvePstackModelTarget(
  sheet: PstackModelSheet,
  playbookId: string,
  role: HarnessRole,
): T3AgentModelOption | undefined {
  const normalizedPlaybook = playbookId.toLowerCase();
  const reviewRole = role === "reviewer" || role === "verifier";
  const entries = reviewRole
    ? (sheet.get("interrogate reviewers") ?? sheet.get("judgment and prose"))
    : (sheet.get(normalizedPlaybook) ?? sheet.get("judgment and prose"));
  if (entries === undefined || entries.length === 0) {
    return undefined;
  }
  const index = role === "verifier" && entries.length > 1 ? 1 : 0;
  const entry = entries[index % entries.length];
  return entry === undefined ? undefined : (parseT3ModelTarget(entry) ?? undefined);
}

function isNamespaceRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    !Array.isArray(value)
  );
}

function resolveRuntimeEnvironment(): ResolvedRuntimeEnvironment {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const upper = globalRecord.T3;
  let runtime: ResolvedRuntimeEnvironment["runtime"] = "none";
  let t3: T3RuntimeGlobal | undefined;
  if (isNamespaceRecord(upper)) {
    t3 = upper as unknown as T3RuntimeGlobal;
    runtime = "T3";
  } else {
    const lower = globalRecord.t3;
    if (isNamespaceRecord(lower)) {
      t3 = lower as unknown as T3RuntimeGlobal;
      runtime = "t3";
    }
  }
  const schemaCandidate = isNamespaceRecord(globalRecord.Schema)
    ? (globalRecord.Schema as unknown as SchemaRuntimeGlobal)
    : t3 !== undefined && isNamespaceRecord(t3.Schema)
      ? (t3.Schema as unknown as SchemaRuntimeGlobal)
      : undefined;
  const effectCandidate = isNamespaceRecord(globalRecord.Effect)
    ? (globalRecord.Effect as unknown as EffectRuntimeGlobal)
    : t3 !== undefined && isNamespaceRecord(t3.Effect)
      ? (t3.Effect as unknown as EffectRuntimeGlobal)
      : undefined;
  return {
    t3,
    runtime,
    schema: schemaCandidate,
    effect: effectCandidate,
  };
}

export function probeT3FormatCapabilities(): T3FormatCapabilities {
  const env = resolveRuntimeEnvironment();
  const t3 = env.t3;
  const effect = env.effect;
  const schema = env.schema;
  return {
    runtime: env.runtime,
    hasWorkflowFunction: typeof t3?.workflow === "function",
    hasDefineWorkflowFunction: typeof t3?.defineWorkflow === "function",
    hasEffect: effect !== undefined,
    hasEffectFn: typeof effect?.fn === "function",
    hasEffectGen: typeof effect?.gen === "function",
    hasEffectTryPromise: typeof effect?.tryPromise === "function",
    hasEffectPromise: typeof effect?.promise === "function",
    hasEffectFail: typeof effect?.fail === "function",
    hasSchema: schema !== undefined,
    hasSchemaStruct: typeof schema?.Struct === "function",
    hasSchemaString: schema?.String !== undefined,
    hasSchemaOptional: typeof schema?.optional === "function",
    hasAgent: typeof t3?.agent === "function",
    hasAgentTry: typeof t3?.agent?.try === "function",
    hasAsk: typeof t3?.ask === "function",
  };
}

function readGlobalHooks(): T3AdapterHooks | undefined {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hooks = globalRecord.__PSTACK_T3_HOOKS__;
  return isRecord(hooks) ? (hooks as unknown as T3AdapterHooks) : undefined;
}

function envCommandForRole(
  role: HarnessRole,
  env: Record<string, string | undefined>,
): string | undefined {
  const key = `PSTACK_${role.toUpperCase()}_CMD`;
  const value = env[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function approvalEnvelope(approved: boolean): HarnessResponse {
  return approved
    ? {
        status: "PASS",
        summary: "human gate approved",
        artifacts: { approved: true },
        findings: [],
      }
    : {
        status: "FAIL",
        summary: "human gate rejected",
        artifacts: { approved: false },
        findings: [],
      };
}

function buildHooksDispatcher(
  hooks: T3AdapterHooks,
  options: BindToT3WorkflowOptions | undefined,
): HarnessDispatcher {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(options?.env ?? {}),
    ...(hooks.env ?? {}),
  };
  const mergedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      mergedEnv[key] = value;
    }
  }
  const roleDispatchers: Partial<Record<HarnessRole, HarnessDispatcher>> = {};
  for (const role of HARNESS_ROLE_VALUES) {
    const explicit = hooks.dispatchers?.[role];
    if (explicit !== undefined) {
      roleDispatchers[role] = explicit;
      continue;
    }
    const command = hooks.commands?.[role] ?? envCommandForRole(role, env);
    if (command !== undefined) {
      roleDispatchers[role] = createCliDispatcher(command, {
        timeoutMs: hooks.timeoutMs ?? 600_000,
        env: mergedEnv,
      });
    }
  }

  const launcher = hooks.launchAgent ?? hooks.agent ?? hooks.agentLauncher;
  const humanApproval =
    hooks.requestHumanApproval ??
    hooks.humanApproval ??
    hooks.humanGate ??
    hooks.approveHuman;

  return async (request) => {
    if (request.kind === "human_gate" && humanApproval !== undefined) {
      const result = await humanApproval(request);
      if (typeof result === "boolean") {
        return approvalEnvelope(result);
      }
      return result;
    }
    if (launcher !== undefined) {
      return launcher(request);
    }
    const roleDispatcher = roleDispatchers[request.role];
    if (roleDispatcher !== undefined) {
      return roleDispatcher(request);
    }
    throw new Error(
      `No T3 agent hook or CLI dispatcher configured for role ${request.role} (step ${request.stepId})`,
    );
  };
}

async function runBoundPlaybook(
  playbook: CompiledPlaybook,
  hooks: T3AdapterHooks,
  options: BindToT3WorkflowOptions | undefined,
  input: BoundPstackWorkflowInput,
): Promise<RunPlaybookResult> {
  const cwd = input.cwd ?? hooks.cwd ?? options?.cwd ?? process.cwd();
  const dispatcher = buildHooksDispatcher(hooks, options);
  return runPlaybook({
    playbook,
    task: input.task,
    cwd,
    dispatcher,
    maxTotalTransitions: hooks.maxTotalTransitions,
    onTrace: hooks.onTrace,
  });
}

function* yieldEffect<T>(effect: unknown): Generator<unknown, T, unknown> {
  return (yield* effect as unknown as Iterable<unknown, T, unknown>) as T;
}

function nativeResponseToHarnessResponse(value: unknown): HarnessResponse {
  if (typeof value === "string") {
    return value;
  }
  if (isRecord(value)) {
    return value as unknown as HarnessResponse;
  }
  return String(value ?? "");
}

function formatAgentBrief(request: HarnessRequest): string {
  const principles =
    request.principles.length === 0
      ? "(none)"
      : request.principles
          .map(
            (principle) =>
              `### ${principle.id} (${principle.sourcePath})\n\n${principle.content}`,
          )
          .join("\n\n");
  const previous =
    request.previousArtifact === null
      ? "(none)"
      : JSON.stringify(request.previousArtifact, null, 2);
  const shellGateLine =
    request.shellGate === undefined
      ? ""
      : `\n\nShell gate: return artifacts.${request.shellGate.commandField} containing a shell command that exits with ${request.shellGate.expectExit === "zero" ? "zero" : "non-zero"}.`;
  return [
    `You are acting as the ${request.role} for pstack playbook "${request.playbookId}", step "${request.stepId}" (${request.title}).`,
    `Task:\n${request.task}`,
    `Instructions:\n${request.instructions}`,
    `Required principles (statically linked):\n${principles}`,
    `Previous artifact:\n${previous}`,
    `Last gate rejection:\n${request.lastGateRejection ?? "(none)"}`,
    `Artifact path:\n${request.artifactPath}`,
    "If the instructions reference t3-pstack skills (for example poteto-mode, architect, arena, interrogate, unslop), use the installed skills as written.",
    `${request.responseContract}${shellGateLine}`,
  ].join("\n\n");
}

function createNativePlaybookGenerator(
  playbook: CompiledPlaybook,
  hooks: T3AdapterHooks,
  bindOptions: BindToT3WorkflowOptions | undefined,
  t3: T3RuntimeGlobal,
  effectRuntime: EffectRuntimeGlobal,
): ((payload: unknown) => Generator<unknown, unknown, unknown>) | undefined {
  const agentFn = t3.agent;
  const askFn = t3.ask;
  if (
    typeof agentFn !== "function" ||
    typeof askFn !== "function" ||
    effectRuntime.fn === undefined ||
    (effectRuntime.tryPromise === undefined && effectRuntime.promise === undefined)
  ) {
    return undefined;
  }

  const generator = function* (payload: unknown): Generator<unknown, unknown, unknown> {
    const payloadRecord = isRecord(payload) ? payload : {};
    const task = typeof payloadRecord.task === "string" ? payloadRecord.task : "";
    const projectOption =
      typeof payloadRecord.project === "string"
        ? payloadRecord.project
        : typeof payloadRecord.cwd === "string"
          ? payloadRecord.cwd
          : typeof payloadRecord.workspace === "string"
            ? payloadRecord.workspace
            : undefined;
    const cwdCandidate =
      typeof payloadRecord.cwd === "string"
        ? payloadRecord.cwd
        : typeof payloadRecord.workspace === "string"
          ? payloadRecord.workspace
          : projectOption !== undefined && path.isAbsolute(projectOption)
            ? projectOption
            : (bindOptions?.cwd ?? hooks.cwd);
    if (cwdCandidate === undefined) {
      const invalidResult: RunPlaybookResult = {
        ok: false,
        status: "failed",
        playbookId: playbook.id,
        finalStepId: null,
        transitions: 0,
        trace: [],
        artifacts: {},
        error: {
          code: "INVALID_PLAYBOOK",
          message: `workflow ${playbook.id} requires a filesystem cwd in its payload (or an absolute project path)`,
        },
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      return invalidResult;
    }
    const cwd = path.resolve(cwdCandidate);
    const project = projectOption ?? cwd;
    const modelSheet = loadPstackModelSheet();
    const startedAt = new Date().toISOString();
    const trace: TraceEntry[] = [];
    const artifacts: Record<string, StepEnvelope> = {};
    const attemptsByStep = new Map<string, number>();
    const stepById = new Map<string, CompiledStep>();
    for (const step of playbook.steps) {
      if (!stepById.has(step.id)) {
        stepById.set(step.id, step);
      }
    }

    let transitions = 0;
    let currentStepId: string | null = playbook.entryStepId;
    let previousArtifact: StepEnvelope | null = null;
    let previousArtifactPath: string | null = null;
    let lastGateRejection: string | null = null;
    let lastStepId: string | null = null;

    const finish = (failure?: RuntimeFailure): RunPlaybookResult => {
      const result: RunPlaybookResult = {
        ok: failure === undefined,
        status: failure === undefined ? "passed" : "failed",
        playbookId: playbook.id,
        finalStepId: lastStepId,
        transitions,
        trace,
        artifacts,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
      if (failure !== undefined) {
        result.error = failure;
      }
      return result;
    };

    if (!isSafeIdentifier(playbook.id)) {
      return finish({
        code: "INVALID_PLAYBOOK",
        message: `playbook id ${JSON.stringify(playbook.id)} is not path-safe`,
      });
    }
    for (const step of playbook.steps) {
      if (!isSafeIdentifier(step.id)) {
        return finish({
          code: "INVALID_PLAYBOOK",
          message: `step id ${JSON.stringify(step.id)} in playbook ${playbook.id} is not path-safe`,
          stepId: step.id,
        });
      }
    }
    if (stepById.size === 0) {
      return finish({
        code: "INVALID_PLAYBOOK",
        message: `playbook ${playbook.id} has no steps`,
        stepId: playbook.entryStepId,
      });
    }

    for (;;) {
      if (currentStepId === null) {
        return finish();
      }
      const step = stepById.get(currentStepId);
      if (step === undefined) {
        return finish({
          code: "INVALID_TRANSITION",
          message: `step ${currentStepId} does not exist in playbook ${playbook.id}`,
          stepId: currentStepId,
        });
      }
      if (transitions >= (hooks.maxTotalTransitions ?? 256)) {
        return finish({
          code: "MAX_TRANSITIONS_EXCEEDED",
          message: `playbook ${playbook.id} exceeded maxTotalTransitions=${hooks.maxTotalTransitions ?? 256}`,
          stepId: step.id,
          ...(lastGateRejection === null ? {} : { gateRejection: lastGateRejection }),
        });
      }
      const usedAttempts = attemptsByStep.get(step.id) ?? 0;
      if (usedAttempts >= step.maxRetries + 1) {
        return finish({
          code: "MAX_RETRIES_EXCEEDED",
          message: `step ${step.id} exceeded maxRetries=${step.maxRetries}`,
          stepId: step.id,
          ...(lastGateRejection === null ? {} : { gateRejection: lastGateRejection }),
        });
      }
      attemptsByStep.set(step.id, usedAttempts + 1);
      const attempt = usedAttempts + 1;
      transitions += 1;
      lastStepId = step.id;

      const statePath = path.join(cwd, ".pstack-state", playbook.id, `${step.id}.json`);
      const request: HarnessRequest = {
        role: step.harnessRole,
        playbookId: playbook.id,
        stepId: step.id,
        kind: step.kind,
        title: step.title,
        instructions: step.instructions,
        task,
        cwd,
        attempt,
        previousArtifact,
        previousArtifactPath,
        lastGateRejection,
        principles: step.linkedPrinciples.map((principle) => ({ ...principle })),
        artifactPath: statePath,
        responseContract: RESPONSE_CONTRACT,
      };
      if (step.shellGate !== undefined) {
        request.shellGate = step.shellGate;
      }

      const started = new Date().toISOString();
      const requiresBoundaryLock = step.kind === "read_only" || step.kind === "cross_review";
      let boundaryBefore: BoundarySnapshot | null = null;
      let boundarySetupError: string | null = null;
      if (requiresBoundaryLock) {
        const snapshot = captureBoundarySnapshot(cwd);
        if (snapshot.ok) {
          boundaryBefore = snapshot.snapshot;
        } else {
          boundarySetupError = snapshot.error;
        }
      }

      let gateRejection: string | null = null;
      let envelope: StepEnvelope | null = null;
      let shellExitCode: number | null | undefined = undefined;

      if (boundarySetupError !== null) {
        gateRejection = `cannot enforce ${step.kind} boundary: ${boundarySetupError}`;
      } else if (step.kind === "human_gate") {
        const askName = `ask:${step.id}:${attempt}`;
        const askOptions: Record<string, unknown> = {
          title: step.title === "" ? step.id : step.title,
          choices: ["approve", "reject"],
          data: {
            playbookId: playbook.id,
            stepId: step.id,
            instructions: step.instructions,
            task,
          },
        };
        let answer: unknown;
        try {
          answer = yield* yieldEffect<unknown>(askFn(askName, askOptions));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          gateRejection = `human gate failed for ${step.id}: ${reason}`;
        }
        if (gateRejection === null) {
          const answerRecord = isRecord(answer) ? answer : {};
          const choice = typeof answerRecord.choice === "string" ? answerRecord.choice : undefined;
          const reason = typeof answerRecord.reason === "string" ? answerRecord.reason : "";
          if (choice === "approve") {
            envelope = {
              status: "PASS",
              summary: reason === "" ? "human approved" : reason,
              artifacts: { choice, reason },
              findings: [],
            };
          } else if (choice === "reject") {
            envelope = {
              status: "FAIL",
              summary: reason === "" ? "human rejected" : reason,
              artifacts: { choice, reason },
              findings: [],
            };
          } else {
            gateRejection = `human gate returned no valid choice for ${step.id}`;
          }
        }
      } else {
        let agentResponse: unknown = undefined;
        let agentFailure: string | null = null;
        const agentName = `agent:${step.id}:${attempt}`;
        const agentOptions: Record<string, unknown> = {
          project,
          brief: formatAgentBrief(request),
          title: `${playbook.id}: ${step.title}`,
        };
        const roleModel =
          hooks.roleModels?.[step.harnessRole] ??
          (modelSheet === null
            ? undefined
            : resolvePstackModelTarget(modelSheet, playbook.id, step.harnessRole));
        if (roleModel !== undefined) {
          agentOptions.model = roleModel;
        }
        try {
          const agentCall =
            typeof agentFn.try === "function"
              ? agentFn.try(agentName, agentOptions)
              : agentFn(agentName, agentOptions);
          const agentResult = yield* yieldEffect<unknown>(agentCall);
          if (isRecord(agentResult) && "outcome" in agentResult) {
            if (agentResult.outcome === "done") {
              agentResponse = agentResult.value;
            } else {
              agentFailure =
                typeof agentResult.reason === "string" && agentResult.reason !== ""
                  ? agentResult.reason
                  : "T3 agent failed";
            }
          } else if (agentResult !== undefined && agentResult !== null) {
            agentResponse = agentResult;
          }
        } catch (error) {
          agentFailure = error instanceof Error ? error.message : String(error);
        }

        if (boundaryBefore !== null) {
          const after = finishBoundaryStep(cwd, boundaryBefore);
          if (!after.ok) {
            gateRejection = `boundary gate failed for ${step.kind} step ${step.id}: ${after.error}`;
          }
        }
        if (gateRejection === null && agentFailure !== null) {
          gateRejection = `harness error: ${agentFailure}`;
        }
        if (gateRejection === null) {
          if (agentResponse === undefined || agentResponse === null) {
            gateRejection = "harness returned no response";
          } else {
            const validation = validateStepResponse(
              step,
              nativeResponseToHarnessResponse(agentResponse),
            );
            if (!validation.ok) {
              gateRejection = validation.error;
            } else {
              envelope = validation.envelope;
            }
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
          const shellPromise = async (): Promise<
            { ok: true; result: ShellCommandResult } | { ok: false; error: string }
          > => {
            try {
              const result = await runShellCommand(
                prepared.command,
                cwd,
                prepared.gate.timeoutMs,
              );
              return { ok: true, result };
            } catch (error) {
              return {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          };
          const shellEffect =
            effectRuntime.tryPromise !== undefined
              ? effectRuntime.tryPromise({ try: shellPromise })
              : effectRuntime.promise?.(shellPromise);
          const shellOutcome = yield* yieldEffect<
            { ok: true; result: ShellCommandResult } | { ok: false; error: string }
          >(shellEffect);
          if (!shellOutcome.ok) {
            shellExitCode = null;
            gateRejection = `shell gate execution failed for ${step.id}: ${shellOutcome.error}`;
          } else {
            shellExitCode = shellOutcome.result.exitCode;
            const evaluation = evaluateShellGateResult(
              step,
              prepared.gate,
              shellOutcome.result,
            );
            if (!evaluation.ok) {
              gateRejection = evaluation.error;
            }
          }
        }
      }

      if (gateRejection !== null) {
        const finished = new Date().toISOString();
        const entry: TraceEntry = {
          stepId: step.id,
          title: step.title,
          kind: step.kind,
          role: step.harnessRole,
          attempt,
          status: "GATE_REJECTED",
          gateRejection,
          startedAt: started,
          finishedAt: finished,
        };
        if (shellExitCode !== undefined) {
          entry.shellExitCode = shellExitCode;
        }
        trace.push(entry);
        hooks.onTrace?.(entry);
        lastGateRejection = gateRejection;
        if (step.nextOnFail === null) {
          return finish({
            code: "GATE_REJECTED",
            message: gateRejection,
            stepId: step.id,
            gateRejection,
          });
        }
        currentStepId = step.nextOnFail;
        continue;
      }

      if (envelope === null) {
        return finish({
          code: "GATE_REJECTED",
          message: "step completed without a validated envelope",
          stepId: step.id,
        });
      }

      const persistedPath = persistStepArtifact(cwd, playbook.id, step.id, envelope);
      artifacts[step.id] = envelope;
      previousArtifact = envelope;
      previousArtifactPath = persistedPath;
      lastGateRejection = null;

      const finished = new Date().toISOString();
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
        startedAt: started,
        finishedAt: finished,
      };
      if (shellExitCode !== undefined) {
        entry.shellExitCode = shellExitCode;
      }
      trace.push(entry);
      hooks.onTrace?.(entry);

      if (envelope.status === "FAIL") {
        if (step.nextOnFail === null) {
          return finish({
            code: "STEP_FAILED",
            message: envelope.summary || `step ${step.id} returned FAIL`,
            stepId: step.id,
          });
        }
        currentStepId = step.nextOnFail;
        continue;
      }
      if (step.nextOnPass === null) {
        return finish();
      }
      currentStepId = step.nextOnPass;
    }
  };

  return generator;
}

function createNativeWorkflowBody(
  playbook: CompiledPlaybook,
  hooks: T3AdapterHooks,
  bindOptions: BindToT3WorkflowOptions | undefined,
  t3: T3RuntimeGlobal,
  effectRuntime: EffectRuntimeGlobal,
): unknown {
  const generator = createNativePlaybookGenerator(
    playbook,
    hooks,
    bindOptions,
    t3,
    effectRuntime,
  );
  if (generator === undefined || effectRuntime.fn === undefined) {
    return undefined;
  }
  return effectRuntime.fn(generator as unknown as (...args: unknown[]) => unknown);
}

function formatRouterBrief(
  task: string,
  cwd: string,
  playbooks: CompiledPlaybook[],
): string {
  const choices = playbooks
    .map((playbook) => `- ${playbook.id}: ${playbook.triggerDescription}`)
    .join("\n");
  return [
    "You are poteto-mode, the pstack router. Read and follow the installed t3-pstack poteto-mode skill.",
    "Do not execute the task. Choose exactly one playbook from the list below and return raw JSON only, with no markdown fences:",
    '{"playbook":"<id>","reason":"<short reason>"}',
    `Task:\n${task}`,
    `Workspace:\n${cwd}`,
    `Available playbooks:\n${choices}`,
  ].join("\n\n");
}

function parseRouterReply(
  value: unknown,
  playbookIds: Set<string>,
): { ok: true; playbookId: string; reason: string } | { ok: false; error: string } {
  let candidate: unknown = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    const attempts = [trimmed];
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1] !== undefined) {
      attempts.push(fenced[1].trim());
    }
    const objectMatch = /\{[\s\S]*\}/.exec(trimmed);
    if (objectMatch?.[0] !== undefined) {
      attempts.push(objectMatch[0]);
    }
    for (const attempt of attempts) {
      try {
        candidate = JSON.parse(attempt);
        break;
      } catch {
        continue;
      }
    }
    if (typeof candidate === "string" && playbookIds.has(candidate)) {
      return { ok: true, playbookId: candidate, reason: "" };
    }
  }
  if (!isRecord(candidate)) {
    return { ok: false, error: "router did not return a JSON object" };
  }
  const candidateId =
    typeof candidate.playbook === "string"
      ? candidate.playbook
      : typeof candidate.playbookId === "string"
        ? candidate.playbookId
        : typeof candidate.id === "string"
          ? candidate.id
          : undefined;
  if (candidateId === undefined || !playbookIds.has(candidateId)) {
    return {
      ok: false,
      error: `router selected an unknown playbook: ${String(candidateId ?? "(missing)")}`,
    };
  }
  return {
    ok: true,
    playbookId: candidateId,
    reason: typeof candidate.reason === "string" ? candidate.reason : "",
  };
}

function nativeFailureResult(playbookId: string, message: string): RunPlaybookResult {
  return {
    ok: false,
    status: "failed",
    playbookId,
    finalStepId: null,
    transitions: 0,
    trace: [],
    artifacts: {},
    error: { code: "INVALID_PLAYBOOK", message },
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

function createNativeRouterWorkflowBody(
  playbooks: CompiledPlaybook[],
  hooks: T3AdapterHooks,
  bindOptions: BindToT3WorkflowOptions | undefined,
  t3: T3RuntimeGlobal,
  effectRuntime: EffectRuntimeGlobal,
): unknown {
  const agentFn = t3.agent;
  if (
    typeof agentFn !== "function" ||
    effectRuntime.fn === undefined ||
    (effectRuntime.tryPromise === undefined && effectRuntime.promise === undefined)
  ) {
    return undefined;
  }

  const generator = function* (payload: unknown): Generator<unknown, unknown, unknown> {
    const payloadRecord = isRecord(payload) ? payload : {};
    const task = typeof payloadRecord.task === "string" ? payloadRecord.task : "";
    const projectOption =
      typeof payloadRecord.project === "string"
        ? payloadRecord.project
        : typeof payloadRecord.cwd === "string"
          ? payloadRecord.cwd
          : typeof payloadRecord.workspace === "string"
            ? payloadRecord.workspace
            : undefined;
    const cwdCandidate =
      typeof payloadRecord.cwd === "string"
        ? payloadRecord.cwd
        : typeof payloadRecord.workspace === "string"
          ? payloadRecord.workspace
          : projectOption !== undefined && path.isAbsolute(projectOption)
            ? projectOption
            : (bindOptions?.cwd ?? hooks.cwd);
    if (cwdCandidate === undefined) {
      return nativeFailureResult(
        "pstack",
        "pstack router requires a filesystem cwd in its payload (or an absolute project path)",
      );
    }
    if (playbooks.length === 0) {
      return nativeFailureResult("pstack", "pstack router has no compiled playbooks");
    }
    const cwd = path.resolve(cwdCandidate);
    const project = projectOption ?? cwd;
    const boundary = captureBoundarySnapshot(cwd);
    if (!boundary.ok) {
      return nativeFailureResult(
        "pstack",
        `cannot enforce routing boundary: ${boundary.error}`,
      );
    }
    const modelSheet = loadPstackModelSheet();
    const routeModel =
      hooks.roleModels?.architect ??
      (modelSheet === null
        ? undefined
        : resolvePstackModelTarget(modelSheet, "pstack-router", "architect"));
    const routeOptions: Record<string, unknown> = {
      project,
      title: "pstack: poteto-mode routing",
      brief: formatRouterBrief(task, cwd, playbooks),
    };
    if (routeModel !== undefined) {
      routeOptions.model = routeModel;
    }
    let routeValue: unknown = undefined;
    let routeError: string | null = null;
    try {
      const routeCall =
        typeof agentFn.try === "function"
          ? agentFn.try("pstack:route", routeOptions)
          : agentFn("pstack:route", routeOptions);
      const routeResult = yield* yieldEffect<unknown>(routeCall);
      if (isRecord(routeResult) && "outcome" in routeResult) {
        if (routeResult.outcome === "done") {
          routeValue = routeResult.value;
        } else {
          routeError =
            typeof routeResult.reason === "string" && routeResult.reason !== ""
              ? routeResult.reason
              : "T3 routing agent failed";
        }
      } else {
        routeValue = routeResult;
      }
    } catch (error) {
      routeError = error instanceof Error ? error.message : String(error);
    }
    const boundaryAfter = finishBoundaryStep(cwd, boundary.snapshot);
    if (!boundaryAfter.ok) {
      return nativeFailureResult(
        "pstack",
        `routing boundary violation: ${boundaryAfter.error}`,
      );
    }
    if (routeError !== null) {
      return nativeFailureResult("pstack", `routing failed: ${routeError}`);
    }
    const parsed = parseRouterReply(
      routeValue,
      new Set(playbooks.map((playbook) => playbook.id)),
    );
    if (!parsed.ok) {
      return nativeFailureResult("pstack", parsed.error);
    }
    const selected = playbooks.find((playbook) => playbook.id === parsed.playbookId);
    if (selected === undefined) {
      return nativeFailureResult("pstack", `router selected missing playbook ${parsed.playbookId}`);
    }
    const playbookGenerator = createNativePlaybookGenerator(
      selected,
      hooks,
      bindOptions,
      t3,
      effectRuntime,
    );
    if (playbookGenerator === undefined) {
      return nativeFailureResult("pstack", "T3 native playbook execution is unavailable");
    }
    return yield* playbookGenerator({ task, cwd, project });
  };

  return effectRuntime.fn(generator as unknown as (...args: unknown[]) => unknown);
}

export function bindPstackRouter(
  playbooks: CompiledPlaybook[],
  options?: BindToT3WorkflowOptions | T3AdapterHooks,
): unknown {
  const normalized = normalizeBindOptions(options);
  const bindOptions = normalized.options;
  const hooks = normalized.hooks;
  const workflowName = "pstack";
  const environment = resolveRuntimeEnvironment();
  const t3 = environment.t3;

  if (environment.runtime === "none" || t3 === undefined) {
    return { name: workflowName, version: 1, playbooks };
  }

  const body =
    createNativeRouterWorkflowBody(
      playbooks,
      hooks,
      bindOptions,
      t3,
      environment.effect ?? {},
    ) ??
    (async () =>
      nativeFailureResult(
        workflowName,
        "this T3 runtime does not expose the native agent/ask workflow primitives",
      ));
  const payload = buildPayloadSchema(environment.schema, true);
  if (typeof t3.workflow === "function") {
    const bound = bindThroughFactory(t3.workflow, workflowName, environment.schema, body);
    if (bound !== undefined) {
      return bound;
    }
  }
  if (typeof t3.defineWorkflow === "function") {
    const bound = bindThroughFactory(
      t3.defineWorkflow,
      workflowName,
      environment.schema,
      body,
    );
    if (bound !== undefined) {
      return bound;
    }
  }
  return {
    name: workflowName,
    version: 1,
    payload,
    resumeAfter: ["5 minutes", "20 minutes", "80 minutes"],
    triggers: [],
    asks: {},
    body,
  };
}

function normalizeWorkflowInput(
  input: unknown,
  fallbackCwd: string,
): BoundPstackWorkflowInput {
  const record = isRecord(input) ? input : {};
  const task = typeof record.task === "string" ? record.task : "";
  const cwd =
    typeof record.cwd === "string"
      ? record.cwd
      : typeof record.project === "string"
        ? record.project
        : fallbackCwd;
  return { task, cwd };
}

function buildPayloadSchema(
  schema: SchemaRuntimeGlobal | undefined,
  includeCwd: boolean,
): unknown {
  if (schema?.Struct === undefined) {
    return {};
  }
  if (schema.String !== undefined) {
    const fields: Record<string, unknown> = { task: schema.String };
    if (includeCwd && schema.String !== undefined) {
      fields.cwd = schema.String;
      if (schema.optional !== undefined) {
        fields.project = schema.optional(schema.String);
      }
    }
    return schema.Struct(fields);
  }
  return schema.Struct({});
}

function createEffectBody(
  run: (input: BoundPstackWorkflowInput) => Promise<RunPlaybookResult>,
  effect: EffectRuntimeGlobal,
  fallbackCwd: string,
): unknown {
  const wrapPromise =
    effect.tryPromise !== undefined
      ? (thunk: () => Promise<RunPlaybookResult>): unknown =>
          effect.tryPromise?.({ try: thunk })
      : effect.promise !== undefined
        ? (thunk: () => Promise<RunPlaybookResult>): unknown => effect.promise?.(thunk)
        : null;
  if (wrapPromise === null) {
    return async (input: unknown) => run(normalizeWorkflowInput(input, fallbackCwd));
  }

  const generator = function* (input: unknown): Generator<unknown, unknown, unknown> {
    const payload = normalizeWorkflowInput(input, fallbackCwd);
    const result = (yield wrapPromise(() => run(payload))) as RunPlaybookResult;
    if (!result.ok) {
      const failure = new Error(
        result.error?.message ?? `pstack workflow ${payload.task || "run"} failed`,
      );
      if (effect.fail !== undefined) {
        return yield effect.fail(failure);
      }
      throw failure;
    }
    return result;
  };

  if (effect.fn !== undefined) {
    return effect.fn(generator as unknown as (...args: unknown[]) => unknown);
  }
  if (effect.gen !== undefined) {
    return (input: unknown) =>
      effect.gen?.(
        function* () {
          return yield* generator(input);
        } as unknown as () => Generator<unknown, unknown, unknown>,
      );
  }
  return async (input: unknown) => run(normalizeWorkflowInput(input, fallbackCwd));
}

function bindThroughFactory(
  factory: (...args: unknown[]) => unknown,
  workflowName: string,
  schema: SchemaRuntimeGlobal | undefined,
  body: unknown,
): unknown {
  const payloadWithCwd = buildPayloadSchema(schema, true);
  const payloadMinimal = buildPayloadSchema(schema, false);
  const attempts: Array<() => unknown> = [
    () => factory(workflowName, { version: 1, payload: payloadWithCwd }, body),
    () => factory(workflowName, { version: 1, payload: payloadMinimal }, body),
    () => factory({ name: workflowName, version: 1, payload: payloadWithCwd, body }),
    () => factory(workflowName, { version: 1, payload: payloadWithCwd, body }),
  ];
  for (const attempt of attempts) {
    try {
      const result = attempt();
      if (result !== undefined && result !== null) {
        return result;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function buildStructuralDefinition(
  workflowName: string,
  schema: SchemaRuntimeGlobal | undefined,
  body: unknown,
): Record<string, unknown> {
  return {
    name: workflowName,
    version: 1,
    payload: buildPayloadSchema(schema, true),
    resumeAfter: ["5 minutes", "20 minutes", "80 minutes"],
    triggers: [],
    asks: {},
    body,
  };
}

function normalizeBindOptions(
  options: BindToT3WorkflowOptions | T3AdapterHooks | undefined,
): { options: BindToT3WorkflowOptions | undefined; hooks: T3AdapterHooks } {
  if (options === undefined) {
    return { options: undefined, hooks: readGlobalHooks() ?? {} };
  }
  if ("hooks" in options) {
    return {
      options,
      hooks: options.hooks ?? readGlobalHooks() ?? {},
    };
  }
  return {
    options: {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    },
    hooks: options,
  };
}

export function bindToT3Workflow(
  playbook: CompiledPlaybook,
  options?: BindToT3WorkflowOptions | T3AdapterHooks,
): unknown {
  const normalized = normalizeBindOptions(options);
  const bindOptions = normalized.options;
  const hooks = normalized.hooks;
  const workflowName = `pstack-${playbook.id}`;
  const run = (input: BoundPstackWorkflowInput): Promise<RunPlaybookResult> =>
    runBoundPlaybook(playbook, hooks, bindOptions, input);
  const environment = resolveRuntimeEnvironment();

  if (hooks.bindWorkflow !== undefined) {
    const custom = hooks.bindWorkflow({
      playbook,
      workflowName,
      run,
      capabilities: probeT3FormatCapabilities(),
      hooks,
    });
    if (custom !== undefined) {
      return custom;
    }
  }

  if (environment.runtime === "none") {
    const bound: BoundPstackWorkflow = {
      name: workflowName,
      version: 1,
      playbook,
      run,
      execute: (runOptions) =>
        runPlaybook({
          ...runOptions,
          playbook,
          task: runOptions?.task ?? "",
          cwd: runOptions?.cwd ?? bindOptions?.cwd ?? hooks.cwd ?? process.cwd(),
          dispatcher: runOptions?.dispatcher ?? buildHooksDispatcher(hooks, bindOptions),
          maxTotalTransitions:
            runOptions?.maxTotalTransitions ?? hooks.maxTotalTransitions,
          onTrace: runOptions?.onTrace ?? hooks.onTrace,
        }),
    };
    return bound;
  }

  const t3 = environment.t3;
  const hasExplicitAgentHooks =
    hooks.launchAgent !== undefined ||
    hooks.agent !== undefined ||
    hooks.agentLauncher !== undefined ||
    hooks.requestHumanApproval !== undefined ||
    hooks.humanApproval !== undefined ||
    hooks.humanGate !== undefined ||
    hooks.approveHuman !== undefined;
  const fallbackCwd = bindOptions?.cwd ?? hooks.cwd ?? process.cwd();
  const nativeBody =
    !hasExplicitAgentHooks && t3 !== undefined && environment.effect !== undefined
      ? createNativeWorkflowBody(playbook, hooks, bindOptions, t3, environment.effect)
      : undefined;
  const body =
    nativeBody ?? createEffectBody(run, environment.effect ?? {}, fallbackCwd);
  if (t3 !== undefined) {
    if (typeof t3.workflow === "function") {
      const bound = bindThroughFactory(t3.workflow, workflowName, environment.schema, body);
      if (bound !== undefined) {
        return bound;
      }
    }
    if (typeof t3.defineWorkflow === "function") {
      const bound = bindThroughFactory(
        t3.defineWorkflow,
        workflowName,
        environment.schema,
        body,
      );
      if (bound !== undefined) {
        return bound;
      }
    }
  }

  return buildStructuralDefinition(workflowName, environment.schema, body);
}
