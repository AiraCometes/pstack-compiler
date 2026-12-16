import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  emitAll,
  MANIFEST_FILE_NAME,
  ROUTER_FILE_NAME,
  type CompiledPlaybook,
  type ManifestPlaybookEntry,
  type PstackManifest,
} from "./codegen/emit.ts";
import {
  extractIRDeterministicFallback,
  extractIRWithAgent,
} from "./compiler/extract.ts";
import {
  IRVerificationError,
  verifyIR,
  type VerificationError,
} from "./compiler/verify.ts";
import {
  defaultT3PstackMirrorDir,
  updateT3PstackWithOverlay,
} from "./integrations/t3-pstack.ts";
import {
  HARNESS_ROLE_VALUES,
  type HarnessRole,
  type PstackIR,
} from "./ir/schema.ts";
import { scanUpstream } from "./parser/markdown.ts";
import {
  createCliDispatcher,
  createMockDispatcher,
  runPlaybook,
  type HarnessDispatcher,
  type RuntimeFailure,
  type TraceEntry,
  type RunPlaybookResult,
} from "./runtime/engine.ts";

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const ADAPTER_PATH = path.resolve(
  fileURLToPath(new URL("./runtime/t3-adapter.ts", import.meta.url)),
);

export class CompilePipelineError extends Error {
  readonly details: unknown;

  constructor(message: string, details?: unknown) {
    super(message);
    this.name = "CompilePipelineError";
    this.details = details;
  }
}

export interface CompilePipelineOptions {
  upstreamDir: string;
  outDir: string;
  extractor?: string | undefined;
}

export interface CompilePipelineSummary {
  outDir: string;
  upstreamCommit: string;
  playbooks: Array<{ id: string; file: string; steps: number }>;
  files: string[];
}

export interface DryRunPlaybookSummary {
  id: string;
  ok: boolean;
  transitions: number;
  trace: TraceEntry[];
  error?: RuntimeFailure | undefined;
}

export interface DryRunReport {
  ok: boolean;
  playbooks: DryRunPlaybookSummary[];
}

export interface RunFromOutOptions {
  outDir: string;
  playbookId: string;
  task: string;
  cwd?: string | undefined;
  commands?: Partial<Record<HarnessRole, string>> | undefined;
}

function gitSync(
  cwd: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readManifest(outDir: string): PstackManifest {
  const manifestPath = path.join(path.resolve(outDir), MANIFEST_FILE_NAME);
  if (!existsSync(manifestPath)) {
    throw new CompilePipelineError(`manifest not found at ${manifestPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CompilePipelineError(`manifest at ${manifestPath} is not valid JSON: ${reason}`);
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.schemaVersion !== "string" ||
    typeof parsed.upstreamCommit !== "string" ||
    typeof parsed.generatedAt !== "string" ||
    !Array.isArray(parsed.playbooks)
  ) {
    throw new CompilePipelineError(`manifest at ${manifestPath} has an invalid shape`);
  }
  const entryFile =
    typeof parsed.entryFile === "string" && parsed.entryFile !== ""
      ? parsed.entryFile
      : undefined;
  const dataFile =
    typeof parsed.dataFile === "string" && parsed.dataFile !== ""
      ? parsed.dataFile
      : undefined;
  const playbooks: ManifestPlaybookEntry[] = parsed.playbooks.map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.file !== "string" ||
      typeof entry.sourcePath !== "string" ||
      typeof entry.sha256 !== "string" ||
      typeof entry.triggerDescription !== "string" ||
      typeof entry.entryStepId !== "string" ||
      typeof entry.stepCount !== "number"
    ) {
      throw new CompilePipelineError(`manifest playbook entry ${index} has an invalid shape`);
    }
    return {
      id: entry.id,
      file: entry.file,
      sourcePath: entry.sourcePath,
      sha256: entry.sha256,
      triggerDescription: entry.triggerDescription,
      entryStepId: entry.entryStepId,
      stepCount: entry.stepCount,
    };
  });
  return {
    schemaVersion: parsed.schemaVersion,
    upstreamCommit: parsed.upstreamCommit,
    generatedAt: parsed.generatedAt,
    ...(entryFile === undefined ? {} : { entryFile }),
    ...(dataFile === undefined ? {} : { dataFile }),
    playbooks,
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

async function loadCompiledPlaybooks(
  outDir: string,
  manifest: PstackManifest,
): Promise<CompiledPlaybook[]> {
  if (manifest.dataFile !== undefined) {
    const filePath = path.join(path.resolve(outDir), manifest.dataFile);
    if (!existsSync(filePath)) {
      throw new CompilePipelineError(`compiled playbook data not found: ${filePath}`);
    }
    let loaded: unknown;
    try {
      loaded = await import(pathToFileURL(filePath).href);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CompilePipelineError(`failed to load compiled playbooks ${filePath}: ${reason}`);
    }
    const exported = isRecord(loaded) ? loaded.default : undefined;
    if (Array.isArray(exported) && exported.every(isCompiledPlaybook)) {
      return exported;
    }
    throw new CompilePipelineError(
      `compiled playbook data ${filePath} did not export a playbook array`,
    );
  }
  const playbooks: CompiledPlaybook[] = [];
  for (const entry of manifest.playbooks) {
    const filePath = path.join(path.resolve(outDir), entry.file);
    if (!existsSync(filePath)) {
      throw new CompilePipelineError(`compiled workflow file not found: ${filePath}`);
    }
    let loaded: unknown;
    try {
      loaded = await import(pathToFileURL(filePath).href);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CompilePipelineError(`failed to load compiled workflow ${filePath}: ${reason}`);
    }
    const exported = isRecord(loaded) ? loaded.default : undefined;
    if (isRecord(exported) && isCompiledPlaybook(exported.playbook)) {
      playbooks.push(exported.playbook);
    } else {
      throw new CompilePipelineError(
        `compiled workflow ${filePath} did not export a bound pstack playbook`,
      );
    }
  }
  return playbooks;
}

function createTempGitRepo(): string {
  const repoDir = mkdtempSync(path.join(tmpdir(), "pstack-dryrun-"));
  const init = spawnSync("git", ["init", "-q"], {
    cwd: repoDir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (init.status !== 0) {
    rmSync(repoDir, { recursive: true, force: true });
    throw new CompilePipelineError(
      `failed to initialize dry-run git repository: ${(init.stderr ?? "").trim()}`,
    );
  }
  writeFileSync(path.join(repoDir, "README.md"), "# pstack dry run\n", "utf8");
  const add = spawnSync("git", ["add", "README.md"], {
    cwd: repoDir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (add.status !== 0) {
    rmSync(repoDir, { recursive: true, force: true });
    throw new CompilePipelineError(
      `failed to stage dry-run file: ${(add.stderr ?? "").trim()}`,
    );
  }
  const commit = spawnSync(
    "git",
    [
      "-c",
      "user.name=pstack-compiler",
      "-c",
      "user.email=pstack-compiler@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "initial",
    ],
    { cwd: repoDir, encoding: "utf8", windowsHide: true },
  );
  if (commit.status !== 0) {
    rmSync(repoDir, { recursive: true, force: true });
    throw new CompilePipelineError(
      `failed to commit dry-run file: ${(commit.stderr ?? "").trim()}`,
    );
  }
  return repoDir;
}

export async function dryRunPlaybooks(
  playbooks: CompiledPlaybook[],
): Promise<DryRunReport> {
  const repoDir = createTempGitRepo();
  const summaries: DryRunPlaybookSummary[] = [];
  try {
    for (const playbook of playbooks) {
      const result = await runPlaybook({
        playbook,
        task: "dry-run",
        cwd: repoDir,
        dispatcher: createMockDispatcher(),
        maxTotalTransitions: 1024,
      });
      const summary: DryRunPlaybookSummary = {
        id: playbook.id,
        ok: result.ok,
        transitions: result.transitions,
        trace: result.trace,
      };
      if (result.error !== undefined) {
        summary.error = result.error;
      }
      summaries.push(summary);
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
  return {
    ok: summaries.every((summary) => summary.ok),
    playbooks: summaries,
  };
}

function runGeneratedTypecheck(stagingDir: string): void {
  const tscBin = path.join(PROJECT_ROOT, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tscBin)) {
    throw new CompilePipelineError(
      `typescript is not installed at ${tscBin}; run bun install`,
    );
  }
  const tsconfigPath = path.join(stagingDir, ".pstack-tsconfig.json");
  const tsconfig = {
    compilerOptions: {
      target: "ESNext",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      skipLibCheck: true,
      verbatimModuleSyntax: true,
      types: ["bun"],
      typeRoots: [path.join(PROJECT_ROOT, "node_modules", "@types")],
    },
    include: ["./pstack*.ts"],
  };
  writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, "utf8");
  const result = spawnSync(process.execPath, [tscBin, "-p", tsconfigPath, "--noEmit"], {
    cwd: stagingDir,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 50 * 1024 * 1024,
  });
  rmSync(tsconfigPath, { force: true });
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    throw new CompilePipelineError(`tsc --noEmit failed for generated workflows:\n${output}`);
  }
}

function deployAtomically(stagingDir: string, outDir: string): void {
  const parent = path.dirname(outDir);
  const base = path.basename(outDir);
  mkdirSync(parent, { recursive: true });
  const backupDir = path.join(
    parent,
    `.${base}.pstack-backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const hadExisting = existsSync(outDir);
  if (hadExisting) {
    renameSync(outDir, backupDir);
  }
  try {
    renameSync(stagingDir, outDir);
  } catch (error) {
    if (hadExisting && existsSync(backupDir)) {
      try {
        renameSync(backupDir, outDir);
      } catch {}
    }
    throw error;
  }
  if (hadExisting) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {}
  }
}

export async function compilePipeline(
  options: CompilePipelineOptions,
): Promise<CompilePipelineSummary> {
  const upstreamAbs = path.resolve(options.upstreamDir);
  const outAbs = path.resolve(options.outDir);
  if (!existsSync(upstreamAbs) || !statSync(upstreamAbs).isDirectory()) {
    throw new CompilePipelineError(`upstream directory does not exist: ${upstreamAbs}`);
  }

  const inventory = scanUpstream(upstreamAbs);
  let ir: PstackIR;
  if (options.extractor !== undefined && options.extractor.trim() !== "") {
    try {
      ir = await extractIRWithAgent(inventory, { extractor: options.extractor });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CompilePipelineError(`IR extraction failed: ${reason}`);
    }
  } else {
    ir = extractIRDeterministicFallback(inventory);
  }

  const verificationErrors: VerificationError[] = verifyIR(ir, inventory);
  if (verificationErrors.length > 0) {
    throw new IRVerificationError(verificationErrors);
  }

  const emitted = emitAll(ir, {
    outputDir: outAbs,
    adapterPath: ADAPTER_PATH,
  });

  const parent = path.dirname(outAbs);
  mkdirSync(parent, { recursive: true });
  const stagingDir = mkdtempSync(path.join(parent, `.${path.basename(outAbs)}.staging-`));
  let deployed = false;
  try {
    for (const [fileName, content] of Object.entries(emitted.files)) {
      const destination = path.join(stagingDir, fileName);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, content, "utf8");
    }
    runGeneratedTypecheck(stagingDir);
    const dryRunReport = await dryRunPlaybooks(emitted.playbooks);
    if (!dryRunReport.ok) {
      throw new CompilePipelineError(
        `dry-run validation failed for playbook(s): ${dryRunReport.playbooks
          .filter((playbook) => !playbook.ok)
          .map((playbook) => `${playbook.id}: ${playbook.error?.message ?? "failed"}`)
          .join("; ")}`,
        dryRunReport,
      );
    }
    deployAtomically(stagingDir, outAbs);
    deployed = true;
    return {
      outDir: outAbs,
      upstreamCommit: ir.upstreamCommit,
      playbooks: emitted.playbooks.map((playbook) => ({
        id: playbook.id,
        file: ROUTER_FILE_NAME,
        steps: playbook.steps.length,
      })),
      files: Object.keys(emitted.files).sort(),
    };
  } finally {
    if (!deployed) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

export async function syncPipeline(
  options: CompilePipelineOptions,
): Promise<CompilePipelineSummary> {
  const upstreamAbs = path.resolve(options.upstreamDir);
  const pull = gitSync(upstreamAbs, ["pull", "--ff-only"]);
  if (pull.status !== 0) {
    throw new CompilePipelineError(
      `git pull --ff-only failed in ${upstreamAbs}: ${pull.stderr.trim() || pull.stdout.trim()}`,
    );
  }
  return compilePipeline(options);
}

export async function dryRunFromOut(outDir: string): Promise<DryRunReport> {
  const outAbs = path.resolve(outDir);
  const manifest = readManifest(outAbs);
  return dryRunPlaybooks(await loadCompiledPlaybooks(outAbs, manifest));
}

export async function runFromOut(options: RunFromOutOptions): Promise<RunPlaybookResult> {
  const outAbs = path.resolve(options.outDir);
  const manifest = readManifest(outAbs);
  const entry = manifest.playbooks.find((playbook) => playbook.id === options.playbookId);
  if (entry === undefined) {
    throw new CompilePipelineError(
      `playbook ${options.playbookId} is not present in ${path.join(outAbs, MANIFEST_FILE_NAME)}`,
    );
  }
  const playbooks = await loadCompiledPlaybooks(outAbs, manifest);
  const playbook = playbooks.find((candidate) => candidate.id === options.playbookId);
  if (playbook === undefined) {
    throw new CompilePipelineError(
      `compiled playbook ${options.playbookId} is missing from ${path.join(outAbs, MANIFEST_FILE_NAME)}`,
    );
  }
  const dispatchers: Partial<Record<HarnessRole, HarnessDispatcher>> = {};
  for (const role of HARNESS_ROLE_VALUES) {
    const command = options.commands?.[role];
    if (command !== undefined && command.trim() !== "") {
      dispatchers[role] = createCliDispatcher(command);
    }
  }
  return runPlaybook({
    playbook,
    task: options.task,
    cwd: options.cwd ?? process.cwd(),
    dispatchers,
  });
}

export interface ParsedCliArgs {
  command: string;
  flags: Record<string, string>;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const command = argv[0];
  if (command === undefined || command.startsWith("--")) {
    throw new CompilePipelineError(
      "usage: pstack-compiler <sync|compile|dry-run|run|update-t3pstack> --out <dir> ...",
    );
  }
  const flags: Record<string, string> = {};
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }
    if (!token.startsWith("--")) {
      throw new CompilePipelineError(`unexpected argument: ${token}`);
    }
    const withoutPrefix = token.slice(2);
    if (withoutPrefix === "") {
      throw new CompilePipelineError("empty flag is not allowed");
    }
    const equalsIndex = withoutPrefix.indexOf("=");
    if (equalsIndex >= 0) {
      flags[withoutPrefix.slice(0, equalsIndex)] = withoutPrefix.slice(equalsIndex + 1);
      continue;
    }
    if (withoutPrefix === "help" || withoutPrefix === "no-install") {
      flags[withoutPrefix] = "true";
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) {
      throw new CompilePipelineError(`flag --${withoutPrefix} requires a value`);
    }
    flags[withoutPrefix] = value;
    index += 1;
  }
  return { command, flags };
}

function requireFlag(flags: Record<string, string>, name: string): string {
  const value = flags[name];
  if (value === undefined || value.trim() === "") {
    throw new CompilePipelineError(`missing required flag --${name}`);
  }
  return value;
}

function roleCommandsFromFlags(
  flags: Record<string, string>,
): Partial<Record<HarnessRole, string>> {
  const commands: Partial<Record<HarnessRole, string>> = {};
  const flagToRole: Array<[string, HarnessRole]> = [
    ["investigator", "investigator"],
    ["architect", "architect"],
    ["implementer", "implementer"],
    ["reviewer", "reviewer"],
    ["verifier", "verifier"],
  ];
  for (const [flagName, role] of flagToRole) {
    const value = flags[flagName];
    if (value !== undefined && value.trim() !== "") {
      commands[role] = value;
    }
  }
  return commands;
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    const parsed = parseCliArgs(argv);
    const { command, flags } = parsed;
    if (flags.help === "true") {
      console.log(
        "usage: pstack-compiler <sync|compile|dry-run|run|update-t3pstack> --out <dir> [options]",
      );
      return 0;
    }
    switch (command) {
      case "sync": {
        const upstreamDir = requireFlag(flags, "upstream");
        const outDir = requireFlag(flags, "out");
        const summary = await syncPipeline({
          upstreamDir,
          outDir,
          extractor: flags.extractor,
        });
        console.log(JSON.stringify(summary, null, 2));
        return 0;
      }
      case "compile": {
        const upstreamDir = requireFlag(flags, "upstream");
        const outDir = requireFlag(flags, "out");
        const summary = await compilePipeline({
          upstreamDir,
          outDir,
          extractor: flags.extractor,
        });
        console.log(JSON.stringify(summary, null, 2));
        return 0;
      }
      case "dry-run": {
        const outDir = requireFlag(flags, "out");
        const report = await dryRunFromOut(outDir);
        console.log(JSON.stringify(report, null, 2));
        return report.ok ? 0 : 1;
      }
      case "run": {
        const outDir = requireFlag(flags, "out");
        const playbookId = requireFlag(flags, "playbook");
        const task = requireFlag(flags, "task");
        const result = await runFromOut({
          outDir,
          playbookId,
          task,
          cwd: flags.cwd,
          commands: roleCommandsFromFlags(flags),
        });
        console.log(JSON.stringify(result, null, 2));
        return result.ok ? 0 : 1;
      }
      case "update-t3pstack": {
        const mirrorDir = flags.mirror ?? defaultT3PstackMirrorDir();
        const result = updateT3PstackWithOverlay({
          mirrorDir,
          upstreamUrl: flags.upstream,
          install: flags["no-install"] === undefined,
          log: (line) => console.error(line),
        });
        if (result.installStdout.trim() !== "") {
          console.log(result.installStdout.trim());
        }
        if (result.installStderr.trim() !== "") {
          console.error(result.installStderr.trim());
        }
        console.log(
          JSON.stringify(
            {
              ok: true,
              mirrorDir: result.mirrorDir,
              commit: result.commit,
              skillPath: result.skillPath,
              installed: result.installStatus === 0,
            },
            null,
            2,
          ),
        );
        return 0;
      }
      default:
        throw new CompilePipelineError(`unknown command: ${command}`);
    }
  } catch (error) {
    if (error instanceof IRVerificationError) {
      console.error(
        JSON.stringify(
          { ok: false, error: "IR_VERIFICATION_FAILED", errors: error.errors },
          null,
          2,
        ),
      );
      return 1;
    }
    if (error instanceof CompilePipelineError) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            error: error.message,
            ...(error.details === undefined ? {} : { details: error.details }),
          },
          null,
          2,
        ),
      );
      return 1;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export const main = runCli;

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
