import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  isSafeIdentifier,
  stepEnvelopeSchema,
  type HarnessRole,
  type ShellGate,
  type StepEnvelope,
  type StepKind,
} from "../ir/schema.ts";
import type { CompiledPlaybook, CompiledStep, LinkedPrinciple } from "../codegen/emit.ts";

export interface HarnessRequest {
  role: HarnessRole;
  playbookId: string;
  stepId: string;
  kind: StepKind;
  title: string;
  instructions: string;
  task: string;
  cwd: string;
  attempt: number;
  previousArtifact: StepEnvelope | null;
  previousArtifactPath: string | null;
  lastGateRejection: string | null;
  principles: LinkedPrinciple[];
  artifactPath: string;
  shellGate?: ShellGate | undefined;
  responseContract: string;
}

export type HarnessResponse = string | StepEnvelope | { raw: string };
export type HarnessDispatcher = (
  request: HarnessRequest,
) => Promise<HarnessResponse> | HarnessResponse;
export type RoleDispatchers = Partial<Record<HarnessRole, HarnessDispatcher>>;

export interface ShellCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type ShellRunner = (
  command: string,
  cwd: string,
  timeoutMs: number,
) => Promise<ShellCommandResult> | ShellCommandResult;

export type RuntimeFailureCode =
  | "GATE_REJECTED"
  | "MAX_RETRIES_EXCEEDED"
  | "MAX_TRANSITIONS_EXCEEDED"
  | "STEP_FAILED"
  | "NO_DISPATCHER"
  | "INVALID_PLAYBOOK"
  | "INVALID_TRANSITION";

export interface RuntimeFailure {
  code: RuntimeFailureCode;
  message: string;
  stepId?: string | undefined;
  gateRejection?: string | undefined;
}

export interface TraceEntry {
  stepId: string;
  title: string;
  kind: StepKind;
  role: HarnessRole;
  attempt: number;
  status: "PASS" | "FAIL" | "SKIP" | "GATE_REJECTED";
  gateRejection?: string | undefined;
  summary?: string | undefined;
  envelope?: StepEnvelope | undefined;
  shellExitCode?: number | null | undefined;
  artifactPath?: string | undefined;
  startedAt: string;
  finishedAt: string;
}

export interface RunPlaybookResult {
  ok: boolean;
  status: "passed" | "failed";
  playbookId: string;
  finalStepId: string | null;
  transitions: number;
  trace: TraceEntry[];
  artifacts: Record<string, StepEnvelope>;
  error?: RuntimeFailure | undefined;
  startedAt: string;
  finishedAt: string;
}

export interface RunPlaybookOptions {
  playbook: CompiledPlaybook;
  task?: string | undefined;
  cwd?: string | undefined;
  dispatcher?: HarnessDispatcher | RoleDispatchers | undefined;
  dispatchers?: HarnessDispatcher | RoleDispatchers | undefined;
  roleDispatchers?: RoleDispatchers | undefined;
  maxTotalTransitions?: number | undefined;
  shellRunner?: ShellRunner | undefined;
  onTrace?: ((entry: TraceEntry) => void) | undefined;
  now?: (() => Date) | undefined;
}

export interface CliDispatcherOptions {
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  env?: Record<string, string> | undefined;
}

export const RESPONSE_CONTRACT =
  'Respond with raw JSON only as a StepEnvelope: {"status":"PASS"|"FAIL"|"SKIP","skipReason"?:string,"summary":string,"artifacts":object,"findings":string[]}';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shellInvocation(command: string): string[][] {
  if (process.platform === "win32") {
    const preferred = process.env.PSTACK_WINDOWS_SHELL;
    if (preferred !== undefined && preferred !== "") {
      return [[preferred, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]];
    }
    return [
      ["pwsh", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
    ];
  }
  return [["sh", "-c", command]];
}

interface ProcessCollection {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill();
    } catch {
      return;
    }
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    try {
      child.kill();
    } catch {
      return;
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
  }
}

function collectProcess(
  argv: string[],
  cwd: string,
  input: string | null,
  timeoutMs: number,
  env: Record<string, string> | undefined,
): Promise<ProcessCollection> {
  return new Promise((resolve) => {
    const executable = argv[0];
    if (executable === undefined) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: "empty command",
      });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, argv.slice(1), {
        cwd,
        stdio: input === null ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        env: env === undefined ? process.env : { ...process.env, ...env },
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;
    let spawnError: string | null = null;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.stdin?.on("error", () => undefined);
    if (input !== null) {
      child.stdin?.end(input);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (finished) {
        return;
      }
      finished = true;
      resolve({
        exitCode: null,
        stdout,
        stderr,
        timedOut: true,
        spawnError: null,
      });
    }, Math.max(1, timeoutMs));
    child.on("error", (error) => {
      spawnError = error.message;
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolve({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        spawnError,
      });
    });
    child.on("close", (code) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        spawnError,
      });
    });
  });
}

export async function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<ShellCommandResult> {
  let lastError: string | null = null;
  for (const invocation of shellInvocation(command)) {
    const result = await collectProcess(invocation, cwd, null, timeoutMs, undefined);
    if (result.spawnError === null) {
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
      };
    }
    lastError = result.spawnError;
  }
  throw new Error(`failed to start shell: ${lastError ?? "unknown error"}`);
}

export function parseCommandLine(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    if (quote !== null) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (char === "\\" && quote === '"') {
        const next = command[index + 1];
        if (next === '"' || next === "\\") {
          current += next;
          index += 1;
          continue;
        }
      }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (char === "\\" && process.platform !== "win32") {
      const next = command[index + 1];
      if (next !== undefined) {
        current += next;
        index += 1;
        hasToken = true;
        continue;
      }
    }
    current += char;
    hasToken = true;
  }
  if (quote !== null) {
    throw new Error(`unterminated quote in command: ${command}`);
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

async function runShellCommandWithInput(
  command: string,
  cwd: string,
  input: string,
  timeoutMs: number,
  env: Record<string, string> | undefined,
): Promise<ShellCommandResult> {
  const argv = parseCommandLine(command);
  if (argv.length === 0) {
    throw new Error("harness command is empty");
  }
  const result = await collectProcess(argv, cwd, input, timeoutMs, env);
  if (result.spawnError !== null) {
    throw new Error(`failed to start harness command: ${result.spawnError}`);
  }
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
  };
}

export function createCliDispatcher(
  command: string,
  options?: CliDispatcherOptions,
): HarnessDispatcher {
  return async (request) => {
    const result = await runShellCommandWithInput(
      command,
      options?.cwd ?? request.cwd,
      JSON.stringify(request),
      options?.timeoutMs ?? 600_000,
      options?.env,
    );
    if (result.timedOut) {
      throw new Error(`harness command timed out for ${request.role} step ${request.stepId}`);
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim();
      throw new Error(
        `harness command exited with ${result.exitCode ?? "null"} for ${request.role} step ${request.stepId}: ${detail}`,
      );
    }
    return result.stdout;
  };
}

export function createMockDispatcher(): HarnessDispatcher {
  return (request) => {
    if (request.kind === "shell_verify") {
      const gate = request.shellGate;
      const commandField = gate?.commandField ?? "command";
      const command = gate?.expectExit === "non_zero" ? "exit 1" : "exit 0";
      const envelope: StepEnvelope = {
        status: "PASS",
        summary: `mock shell verification for ${request.stepId}`,
        artifacts: { [commandField]: command },
        findings: [],
      };
      return JSON.stringify(envelope);
    }
    if (request.kind === "human_gate") {
      const envelope: StepEnvelope = {
        status: "PASS",
        summary: `mock human approval for ${request.stepId}`,
        artifacts: { approved: true },
        findings: [],
      };
      return JSON.stringify(envelope);
    }
    const envelope: StepEnvelope = {
      status: "PASS",
      summary: `mock ${request.role} execution for ${request.stepId}`,
      artifacts: {},
      findings: [],
    };
    return JSON.stringify(envelope);
  };
}

interface GitCommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: string[]): GitCommandResult {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 50 * 1024 * 1024,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export interface GitSnapshotEntry {
  status: string;
  content: Buffer | null;
  hash: string | null;
  mode: number | null;
}

export interface GitSnapshot {
  entries: Map<string, GitSnapshotEntry>;
  fingerprint: string;
  rawStatus: string;
  indexContent: Buffer | null;
}

export type BoundarySnapshot = GitSnapshot;

function isStatePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized === ".pstack-state" || normalized.startsWith(".pstack-state/");
}

function parsePorcelainLine(line: string): { status: string; path: string } | null {
  if (line.length < 4) {
    return null;
  }
  const status = line.slice(0, 2);
  let rawPath = line.slice(3);
  if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
    try {
      const decoded: unknown = JSON.parse(rawPath);
      if (typeof decoded === "string") {
        rawPath = decoded;
      }
    } catch {
      rawPath = rawPath.slice(1, -1);
    }
  }
  if (rawPath.includes(" -> ")) {
    const parts = rawPath.split(" -> ");
    rawPath = parts[parts.length - 1] ?? rawPath;
  }
  return { status, path: rawPath.replace(/\\/g, "/") };
}

function fileHash(content: Buffer | null): string | null {
  if (content === null) {
    return null;
  }
  return createHash("sha256").update(content).digest("hex");
}

function readFileBuffer(filePath: string): Buffer | null {
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink()) {
      return readlinkBuffer(filePath);
    }
    if (!existsSync(filePath)) {
      return null;
    }
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

function readFileMode(filePath: string): number | null {
  try {
    return lstatSync(filePath).mode;
  } catch {
    return null;
  }
}

function readlinkBuffer(filePath: string): Buffer | null {
  try {
    const target = realpathSync(filePath);
    return readFileSync(target);
  } catch {
    return null;
  }
}

function gitIndexPath(cwd: string): string | null {
  const result = git(cwd, ["rev-parse", "--git-path", "index"]);
  if (result.status !== 0) {
    return null;
  }
  const rawPath = result.stdout.trim();
  if (rawPath === "") {
    return null;
  }
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
}

function readGitIndex(cwd: string): Buffer | null {
  const indexPath = gitIndexPath(cwd);
  return indexPath === null ? null : readFileBuffer(indexPath);
}

function restoreGitIndex(cwd: string, content: Buffer | null): void {
  const indexPath = gitIndexPath(cwd);
  if (indexPath === null) {
    return;
  }
  if (content === null) {
    rmSync(indexPath, { force: true });
    return;
  }
  mkdirSync(path.dirname(indexPath), { recursive: true });
  writeFileSync(indexPath, content);
}

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}${path.sep}`);
}

function resolveSafeParent(
  cwd: string,
  relativePath: string,
  createParents: boolean,
): { target: string; rootReal: string } | null {
  try {
    const rootReal = realpathSync(cwd);
    const segments = relativePath.split("/");
    if (
      segments.length === 0 ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return null;
    }
    let current = rootReal;
    for (const segment of segments.slice(0, -1)) {
      const next = path.join(current, segment);
      if (existsSync(next)) {
        const stats = lstatSync(next);
        if (stats.isSymbolicLink() || !stats.isDirectory()) {
          return null;
        }
        const nextReal = realpathSync(next);
        if (!isWithinRoot(rootReal, nextReal)) {
          return null;
        }
        current = nextReal;
        continue;
      }
      if (!createParents) {
        return null;
      }
      mkdirSync(next);
      const nextReal = realpathSync(next);
      if (!isWithinRoot(rootReal, nextReal)) {
        return null;
      }
      current = nextReal;
    }
    const target = path.join(current, segments[segments.length - 1] ?? "");
    const parentReal = realpathSync(path.dirname(target));
    if (!isWithinRoot(rootReal, parentReal)) {
      return null;
    }
    return { target, rootReal };
  } catch {
    return null;
  }
}

function writeFileWithinRoot(
  cwd: string,
  relativePath: string,
  content: Buffer,
  mode?: number | null,
): void {
  const resolved = resolveSafeParent(cwd, relativePath, true);
  if (resolved === null) {
    return;
  }
  let stats: ReturnType<typeof lstatSync> | null = null;
  try {
    stats = lstatSync(resolved.target);
  } catch {
    stats = null;
  }
  if (stats !== null) {
    try {
      rmSync(resolved.target, { recursive: stats.isDirectory(), force: true });
    } catch {
      return;
    }
  }
  try {
    writeFileSync(resolved.target, content);
    if (mode !== undefined && mode !== null) {
      chmodSync(resolved.target, mode & 0o7777);
    }
  } catch {
    return;
  }
}

function removePathWithinRoot(cwd: string, relativePath: string): void {
  const resolved = resolveSafeParent(cwd, relativePath, false);
  if (resolved === null) {
    return;
  }
  try {
    const stats = lstatSync(resolved.target);
    if (stats.isSymbolicLink()) {
      rmSync(resolved.target, { force: true });
    } else {
      rmSync(resolved.target, { recursive: true, force: true });
    }
  } catch {
    return;
  }
}

function readGitSnapshot(cwd: string): { ok: true; snapshot: GitSnapshot } | { ok: false; error: string } {
  const statusResult = git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  if (statusResult.status !== 0) {
    return {
      ok: false,
      error: `git status failed: ${statusResult.stderr.trim() || statusResult.stdout.trim()}`,
    };
  }

  const entries = new Map<string, GitSnapshotEntry>();
  const statusLines: string[] = [];
  for (const line of statusResult.stdout.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const parsed = parsePorcelainLine(line);
    if (parsed === null || isStatePath(parsed.path)) {
      continue;
    }
    statusLines.push(`${parsed.status} ${parsed.path}`);
    const absolutePath = path.join(cwd, ...parsed.path.split("/"));
    const content = readFileBuffer(absolutePath);
    entries.set(parsed.path, {
      status: parsed.status,
      content,
      hash: fileHash(content),
      mode: readFileMode(absolutePath),
    });
  }

  const ignoredResult = git(cwd, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
  ]);
  if (ignoredResult.status === 0) {
    for (const ignoredPathRaw of ignoredResult.stdout.split("\0")) {
      if (ignoredPathRaw === "") {
        continue;
      }
      const ignoredPath = ignoredPathRaw.replace(/\\/g, "/");
      if (isStatePath(ignoredPath) || entries.has(ignoredPath)) {
        continue;
      }
      statusLines.push(`!! ${ignoredPath}`);
      const absolutePath = path.join(cwd, ...ignoredPath.split("/"));
      const content = readFileBuffer(absolutePath);
      entries.set(ignoredPath, {
        status: "!!",
        content,
        hash: fileHash(content),
        mode: readFileMode(absolutePath),
      });
    }
  }

  const indexContent = readGitIndex(cwd);
  const unstaged = git(cwd, ["diff", "--binary", "--no-color"]);
  const staged = git(cwd, ["diff", "--cached", "--binary", "--no-color"]);
  const fingerprint = createHash("sha256")
    .update(statusLines.sort().join("\n"))
    .update("\0")
    .update(unstaged.stdout)
    .update("\0")
    .update(staged.stdout)
    .update("\0")
    .update(indexContent === null ? "no-index" : createHash("sha256").update(indexContent).digest("hex"))
    .digest("hex");

  return {
    ok: true,
    snapshot: {
      entries,
      fingerprint,
      rawStatus: statusLines.sort().join("\n"),
      indexContent,
    },
  };
}

function changedPathsBetween(before: GitSnapshot, after: GitSnapshot): string[] {
  const changed = new Set<string>();
  for (const [filePath, beforeEntry] of before.entries) {
    const afterEntry = after.entries.get(filePath);
    if (
      afterEntry === undefined ||
      afterEntry.status !== beforeEntry.status ||
      afterEntry.hash !== beforeEntry.hash ||
      afterEntry.mode !== beforeEntry.mode
    ) {
      changed.add(filePath);
    }
  }
  for (const [filePath, afterEntry] of after.entries) {
    const beforeEntry = before.entries.get(filePath);
    if (
      beforeEntry === undefined ||
      beforeEntry.status !== afterEntry.status ||
      beforeEntry.hash !== afterEntry.hash ||
      beforeEntry.mode !== afterEntry.mode
    ) {
      changed.add(filePath);
    }
  }
  if (changed.size === 0 && before.fingerprint !== after.fingerprint) {
    for (const filePath of after.entries.keys()) {
      changed.add(filePath);
    }
    for (const filePath of before.entries.keys()) {
      changed.add(filePath);
    }
    if (changed.size === 0) {
      changed.add("(index)");
    }
  }
  return [...changed].sort();
}

function revertUnauthorizedChanges(
  cwd: string,
  before: GitSnapshot,
  changedPaths: string[],
): void {
  restoreGitIndex(cwd, before.indexContent);
  for (const filePath of changedPaths) {
    if (filePath === "(index)") {
      continue;
    }
    const beforeEntry = before.entries.get(filePath);
    if (beforeEntry !== undefined) {
      if (beforeEntry.content !== null) {
        writeFileWithinRoot(cwd, filePath, beforeEntry.content, beforeEntry.mode);
      } else {
        removePathWithinRoot(cwd, filePath);
      }
      continue;
    }
    const checkout = git(cwd, ["checkout", "--", filePath]);
    if (checkout.status !== 0) {
      git(cwd, ["clean", "-fdx", "--", filePath]);
      removePathWithinRoot(cwd, filePath);
    }
  }
  restoreGitIndex(cwd, before.indexContent);
}

export type EnvelopeValidationResult =
  | { ok: true; envelope: StepEnvelope }
  | { ok: false; error: string };

function validateEnvelopeResponse(
  response: HarnessResponse,
): { ok: true; envelope: StepEnvelope } | { ok: false; error: string } {
  let candidate: unknown;
  if (typeof response === "string") {
    try {
      candidate = JSON.parse(response);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `response is not a JSON envelope: ${reason}` };
    }
  } else if (
    isRecord(response) &&
    typeof (response as unknown as Record<string, unknown>).raw === "string" &&
    !("status" in response)
  ) {
    try {
      candidate = JSON.parse((response as unknown as Record<string, unknown>).raw as string);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `response is not a JSON envelope: ${reason}` };
    }
  } else {
    candidate = response;
  }
  if (!isRecord(candidate)) {
    return { ok: false, error: "response must be a JSON object envelope" };
  }
  const parsed = stepEnvelopeSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      error: `response does not match StepEnvelope: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    };
  }
  return { ok: true, envelope: parsed.data };
}

export function validateStepResponse(
  step: CompiledStep,
  response: HarnessResponse,
): EnvelopeValidationResult {
  const parsed = validateEnvelopeResponse(response);
  if (!parsed.ok) {
    return parsed;
  }
  const envelope = parsed.envelope;
  if (envelope.status === "SKIP") {
    if (!step.skippable) {
      return { ok: false, error: `step ${step.id} is not skippable but returned SKIP` };
    }
    if (envelope.skipReason === undefined || envelope.skipReason.trim() === "") {
      return { ok: false, error: `step ${step.id} returned SKIP without skipReason` };
    }
  }
  return { ok: true, envelope };
}

export function prepareShellGateCommand(
  step: CompiledStep,
  envelope: StepEnvelope,
): { ok: true; gate: ShellGate; command: string } | { ok: false; error: string } {
  const gate = step.shellGate;
  if (gate === undefined) {
    return { ok: false, error: `shell_verify step ${step.id} has no shellGate` };
  }
  const commandValue = envelope.artifacts[gate.commandField];
  if (typeof commandValue !== "string" || commandValue.trim() === "") {
    return {
      ok: false,
      error: `shell_verify step ${step.id} requires artifacts.${gate.commandField} as a command string`,
    };
  }
  return { ok: true, gate, command: commandValue };
}

export function evaluateShellGateResult(
  step: CompiledStep,
  gate: ShellGate,
  result: ShellCommandResult,
): { ok: true } | { ok: false; error: string } {
  const commandNotFound =
    !result.timedOut &&
    result.exitCode !== null &&
    (result.exitCode === 126 ||
      result.exitCode === 127 ||
      (process.platform === "win32" &&
        /is not recognized as the name of a cmdlet|CommandNotFoundException|The term '.*' is not recognized/i.test(
          result.stderr,
        )));
  const passed =
    !result.timedOut &&
    !commandNotFound &&
    (gate.expectExit === "zero"
      ? result.exitCode === 0
      : result.exitCode !== null && result.exitCode !== 0);
  if (passed) {
    return { ok: true };
  }
  return {
    ok: false,
    error: commandNotFound
      ? `shell gate failed for ${step.id}: command not found or not executable`
      : `shell gate failed for ${step.id}: expectExit=${gate.expectExit}, exitCode=${String(result.exitCode)}${result.timedOut ? ", timed out" : ""}`,
  };
}

function resolveRoleDispatcher(
  options: RunPlaybookOptions,
  role: HarnessRole,
): HarnessDispatcher | undefined {
  const roleMap: Partial<Record<HarnessRole, HarnessDispatcher>> = {};
  let single: HarnessDispatcher | undefined;
  for (const source of [options.dispatcher, options.dispatchers, options.roleDispatchers]) {
    if (source === undefined) {
      continue;
    }
    if (typeof source === "function") {
      single = source;
    } else {
      for (const key of Object.keys(source) as HarnessRole[]) {
        const dispatcher = source[key];
        if (dispatcher !== undefined) {
          roleMap[key] = dispatcher;
        }
      }
    }
  }
  return roleMap[role] ?? single;
}

function stepStatePath(cwd: string, playbookId: string, stepId: string): string {
  return path.join(cwd, ".pstack-state", playbookId, `${stepId}.json`);
}

function writeArtifact(filePath: string, envelope: StepEnvelope): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
}

export function captureBoundarySnapshot(
  cwd: string,
): { ok: true; snapshot: BoundarySnapshot } | { ok: false; error: string } {
  return readGitSnapshot(cwd);
}

export function finishBoundaryStep(
  cwd: string,
  before: BoundarySnapshot,
): { ok: true } | { ok: false; error: string } {
  const afterResult = readGitSnapshot(cwd);
  if (!afterResult.ok) {
    return { ok: false, error: `cannot verify boundary after step: ${afterResult.error}` };
  }
  const changed = changedPathsBetween(before, afterResult.snapshot);
  if (changed.length === 0) {
    return { ok: true };
  }
  revertUnauthorizedChanges(cwd, before, changed);
  return { ok: false, error: `unauthorized working tree change: ${changed.join(", ")}` };
}

export function persistStepArtifact(
  cwd: string,
  playbookId: string,
  stepId: string,
  envelope: StepEnvelope,
): string {
  const statePath = stepStatePath(cwd, playbookId, stepId);
  writeArtifact(statePath, envelope);
  return statePath;
}

export async function runPlaybook(options: RunPlaybookOptions): Promise<RunPlaybookResult> {
  const playbook = options.playbook;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const task = options.task ?? "";
  const maxTotalTransitions = options.maxTotalTransitions ?? 256;
  const shellRunner = options.shellRunner ?? runShellCommand;
  const now = options.now ?? (() => new Date());

  const startedAt = now().toISOString();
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
      finishedAt: now().toISOString(),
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

    if (transitions >= maxTotalTransitions) {
      return finish({
        code: "MAX_TRANSITIONS_EXCEEDED",
        message: `playbook ${playbook.id} exceeded maxTotalTransitions=${maxTotalTransitions}`,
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

    const dispatcher = resolveRoleDispatcher(options, step.harnessRole);
    if (dispatcher === undefined) {
      return finish({
        code: "NO_DISPATCHER",
        message: `no harness dispatcher configured for role ${step.harnessRole} (step ${step.id})`,
        stepId: step.id,
      });
    }

    const statePath = stepStatePath(cwd, playbook.id, step.id);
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

    const started = now().toISOString();
    const requiresBoundaryLock = step.kind === "read_only" || step.kind === "cross_review";
    let beforeSnapshot: GitSnapshot | null = null;
    let boundarySetupError: string | null = null;
    if (requiresBoundaryLock) {
      const snapshot = readGitSnapshot(cwd);
      if (snapshot.ok) {
        beforeSnapshot = snapshot.snapshot;
      } else {
        boundarySetupError = snapshot.error;
      }
    }

    let gateRejection: string | null = null;
    let envelope: StepEnvelope | null = null;
    let shellExitCode: number | null | undefined = undefined;

    if (boundarySetupError !== null) {
      gateRejection = `cannot enforce ${step.kind} boundary: ${boundarySetupError}`;
    } else {
      let response: HarnessResponse | undefined;
      let dispatchError: string | null = null;
      try {
        response = await dispatcher(request);
      } catch (error) {
        dispatchError = error instanceof Error ? error.message : String(error);
      }

      if (beforeSnapshot !== null) {
        const afterResult = readGitSnapshot(cwd);
        if (!afterResult.ok) {
          gateRejection = `cannot verify ${step.kind} boundary after step: ${afterResult.error}`;
        } else {
          const changed = changedPathsBetween(beforeSnapshot, afterResult.snapshot);
          if (changed.length > 0) {
            revertUnauthorizedChanges(cwd, beforeSnapshot, changed);
            gateRejection = `unauthorized working tree change during ${step.kind} step ${step.id}: ${changed.join(", ")}`;
          }
        }
      }

      if (gateRejection === null && dispatchError !== null) {
        gateRejection = `harness error: ${dispatchError}`;
      }

      if (gateRejection === null && response !== undefined) {
        const validation = validateStepResponse(step, response);
        if (!validation.ok) {
          gateRejection = validation.error;
        } else {
          envelope = validation.envelope;
          if (envelope.status === "PASS" && step.kind === "shell_verify") {
            const prepared = prepareShellGateCommand(step, envelope);
            if (!prepared.ok) {
              gateRejection = prepared.error;
            } else {
              let shellResult: ShellCommandResult | null = null;
              try {
                shellResult = await shellRunner(
                  prepared.command,
                  cwd,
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
        }
      } else if (gateRejection === null && response === undefined) {
        gateRejection = "harness returned no response";
      }
    }

    if (gateRejection !== null) {
      const finished = now().toISOString();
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
      options.onTrace?.(entry);
      lastGateRejection = gateRejection;
      const nextOnFail = step.nextOnFail;
      if (nextOnFail === null) {
        return finish({
          code: "GATE_REJECTED",
          message: gateRejection,
          stepId: step.id,
          gateRejection,
        });
      }
      currentStepId = nextOnFail;
      continue;
    }

    if (envelope === null) {
      return finish({
        code: "GATE_REJECTED",
        message: "step completed without a validated envelope",
        stepId: step.id,
      });
    }

    writeArtifact(statePath, envelope);
    artifacts[step.id] = envelope;
    previousArtifact = envelope;
    previousArtifactPath = statePath;
    lastGateRejection = null;

    const finished = now().toISOString();
    const entry: TraceEntry = {
      stepId: step.id,
      title: step.title,
      kind: step.kind,
      role: step.harnessRole,
      attempt,
      status: envelope.status,
      summary: envelope.summary,
      envelope,
      artifactPath: statePath,
      startedAt: started,
      finishedAt: finished,
    };
    if (shellExitCode !== undefined) {
      entry.shellExitCode = shellExitCode;
    }
    trace.push(entry);
    options.onTrace?.(entry);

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
}

export async function dryRunPlaybook(
  playbook: CompiledPlaybook,
  options?: { cwd?: string | undefined; maxTotalTransitions?: number | undefined },
): Promise<RunPlaybookResult> {
  return runPlaybook({
    playbook,
    task: "dry-run",
    cwd: options?.cwd ?? process.cwd(),
    dispatcher: createMockDispatcher(),
    maxTotalTransitions: options?.maxTotalTransitions,
  });
}

export const executePlaybook = runPlaybook;
