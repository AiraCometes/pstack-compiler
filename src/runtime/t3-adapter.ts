import { HARNESS_ROLE_VALUES, type HarnessRole } from "../ir/schema.ts";
import type { CompiledPlaybook } from "../codegen/emit.ts";
import {
  createCliDispatcher,
  runPlaybook,
  type HarnessDispatcher,
  type HarnessRequest,
  type HarnessResponse,
  type RoleDispatchers,
  type RunPlaybookOptions,
  type RunPlaybookResult,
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
}

export interface T3BindContext {
  playbook: CompiledPlaybook;
  workflowName: string;
  run: (input: BoundPstackWorkflowInput) => Promise<RunPlaybookResult>;
  capabilities: T3FormatCapabilities;
  hooks: T3AdapterHooks;
}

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

interface T3RuntimeGlobal {
  workflow?: (...args: unknown[]) => unknown;
  defineWorkflow?: (...args: unknown[]) => unknown;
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
    if (includeCwd && schema.optional !== undefined) {
      fields.cwd = schema.optional(schema.String);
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

  const body = createEffectBody(
    run,
    environment.effect ?? {},
    bindOptions?.cwd ?? hooks.cwd ?? process.cwd(),
  );

  const t3 = environment.t3;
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
