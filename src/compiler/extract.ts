import { spawn, spawnSync } from "node:child_process";
import {
  IR_SCHEMA_VERSION,
  pstackIRSchema,
  type HarnessRole,
  type PstackIR,
  type PrincipleIR,
  type StepIR,
  type StepKind,
} from "../ir/schema.ts";
import {
  parseFrontmatter,
  type ScannedDocument,
  type UpstreamInventory,
} from "../parser/markdown.ts";

export interface ExtractIRWithAgentOptions {
  extractor?: string | undefined;
  command?: string | undefined;
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  env?: Record<string, string> | undefined;
}

interface ProcessOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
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

async function runExtractorProcess(
  command: string,
  input: string,
  cwd: string,
  timeoutMs: number,
  env: Record<string, string> | undefined,
): Promise<ProcessOutput> {
  const argv = parseCommandLine(command);
  if (argv.length === 0) {
    throw new Error("extractor command is empty");
  }
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0] ?? "", argv.slice(1), {
        cwd,
        stdio: "pipe",
        env: env === undefined ? process.env : { ...process.env, ...env },
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reject(new Error(`failed to start extractor: ${reason}`));
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (finished) {
        return;
      }
      finished = true;
      resolve({ exitCode: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.on("error", (error) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      reject(new Error(`failed to start extractor: ${error.message}`));
    });
    child.on("close", (code) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });
  });
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function findBalancedJsonObject(text: string): { ok: true; value: unknown } | { ok: false } {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, index + 1);
          const parsed = tryParseJson(candidate);
          if (parsed.ok) {
            return parsed;
          }
          break;
        }
      }
    }
  }
  return { ok: false };
}

export function extractJsonPayload(rawOutput: string): unknown {
  const trimmed = rawOutput.trim();
  if (trimmed === "") {
    throw new Error("agent returned empty output");
  }
  const direct = tryParseJson(trimmed);
  if (direct.ok) {
    return direct.value;
  }

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (let match = fencePattern.exec(trimmed); match !== null; match = fencePattern.exec(trimmed)) {
    const fenced = (match[1] ?? "").trim();
    const parsedFence = tryParseJson(fenced);
    if (parsedFence.ok) {
      return parsedFence.value;
    }
    const balancedFence = findBalancedJsonObject(fenced);
    if (balancedFence.ok) {
      return balancedFence.value;
    }
  }

  const balanced = findBalancedJsonObject(trimmed);
  if (balanced.ok) {
    return balanced.value;
  }
  throw new Error("agent output does not contain a valid JSON object");
}

export function deriveTriggerDescription(document: ScannedDocument): string {
  const { frontmatter, body } = parseFrontmatter(document.content);
  const description = frontmatter.description;
  if (typeof description === "string" && description.trim() !== "") {
    return description.trim();
  }
  const lines = body.split(/\r?\n/);
  const paragraph: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") {
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    if (trimmed.startsWith("#")) {
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    paragraph.push(trimmed);
  }
  const text = paragraph
    .join(" ")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text !== "") {
    return text.length > 300 ? `${text.slice(0, 297)}...` : text;
  }
  return document.title;
}

function buildPrincipleEntries(
  rawPrinciples: unknown[],
  inventory: UpstreamInventory,
): PrincipleIR[] {
  const upstreamById = new Map(inventory.principles.map((principle) => [principle.id, principle]));
  const hydrated: PrincipleIR[] = [];
  for (const raw of rawPrinciples) {
    let id: string | undefined;
    if (typeof raw === "string") {
      id = raw;
    } else if (isRecord(raw)) {
      id = stringField(raw, "id");
    }
    if (id === undefined || id.trim() === "") {
      throw new Error("agent IR principle entry is missing an id");
    }
    const upstream = upstreamById.get(id);
    if (upstream !== undefined) {
      hydrated.push({
        id,
        sourcePath: upstream.path,
        sha256: upstream.sha256,
        content: upstream.content,
      });
    } else {
      hydrated.push({ id, sourcePath: "", sha256: "", content: "" });
    }
  }
  return hydrated;
}

function buildStepCandidate(
  raw: unknown,
  upstreamPlaybook: ScannedDocument | undefined,
): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new Error("agent IR step entry must be an object");
  }
  const stepId = stringField(raw, "id") ?? "";
  const candidate: Record<string, unknown> = {
    id: stepId,
    title: stringField(raw, "title") ?? stepId,
    sourceAnchor:
      stringField(raw, "sourceAnchor") ??
      (upstreamPlaybook === undefined ? "" : upstreamPlaybook.path),
    kind: raw.kind,
    harnessRole: raw.harnessRole,
    instructions: stringField(raw, "instructions") ?? "",
    requiredPrinciples: Array.isArray(raw.requiredPrinciples) ? raw.requiredPrinciples : [],
    skippable: typeof raw.skippable === "boolean" ? raw.skippable : false,
    nextOnPass: typeof raw.nextOnPass === "string" ? raw.nextOnPass : null,
    nextOnFail: typeof raw.nextOnFail === "string" ? raw.nextOnFail : null,
    maxRetries: typeof raw.maxRetries === "number" ? raw.maxRetries : 0,
  };
  if (raw.shellGate !== undefined && raw.shellGate !== null) {
    candidate.shellGate = raw.shellGate;
  }
  return candidate;
}

export function hydrateIRWithInventory(raw: unknown, inventory: UpstreamInventory): PstackIR {
  if (!isRecord(raw)) {
    throw new Error("agent output must be a JSON object");
  }
  if (!Array.isArray(raw.principles)) {
    throw new Error("agent IR is missing a principles array");
  }
  if (!Array.isArray(raw.playbooks)) {
    throw new Error("agent IR is missing a playbooks array");
  }

  const principles = buildPrincipleEntries(raw.principles, inventory);
  const upstreamPlaybooks = new Map(inventory.playbooks.map((playbook) => [playbook.id, playbook]));

  const playbooks = raw.playbooks.map((rawPlaybook) => {
    if (!isRecord(rawPlaybook)) {
      throw new Error("agent IR playbook entry must be an object");
    }
    const id = stringField(rawPlaybook, "id");
    if (id === undefined || id.trim() === "") {
      throw new Error("agent IR playbook entry is missing an id");
    }
    const upstream = upstreamPlaybooks.get(id);
    if (!Array.isArray(rawPlaybook.steps)) {
      throw new Error(`agent IR playbook ${id} is missing its steps array`);
    }
    const rawEntry = stringField(rawPlaybook, "entryStepId");
    return {
      id,
      sourcePath: upstream?.path ?? "",
      sha256: upstream?.sha256 ?? "",
      triggerDescription:
        stringField(rawPlaybook, "triggerDescription") ??
        (upstream === undefined ? `${id} playbook` : deriveTriggerDescription(upstream)),
      entryStepId: rawEntry ?? "",
      steps: rawPlaybook.steps.map((step) => buildStepCandidate(step, upstream)),
    };
  });

  const schemaVersionRaw = stringField(raw, "schemaVersion");
  const generatedAtRaw = stringField(raw, "generatedAt");
  const candidate = {
    schemaVersion:
      schemaVersionRaw !== undefined && schemaVersionRaw.trim() !== ""
        ? schemaVersionRaw
        : IR_SCHEMA_VERSION,
    upstreamCommit: inventory.upstreamCommit,
    generatedAt:
      generatedAtRaw !== undefined && generatedAtRaw.trim() !== ""
        ? generatedAtRaw
        : new Date().toISOString(),
    principles,
    playbooks,
  };
  const parsed = pstackIRSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `agent IR failed schema validation: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

export const hydrateIR = hydrateIRWithInventory;

export async function extractIRWithAgent(
  inventory: UpstreamInventory,
  options?: string | ExtractIRWithAgentOptions,
): Promise<PstackIR> {
  const resolved: ExtractIRWithAgentOptions =
    typeof options === "string" ? { extractor: options } : (options ?? {});
  const command = resolved.extractor ?? resolved.command;
  if (command === undefined || command.trim() === "") {
    return extractIRDeterministicFallback(inventory);
  }
  const output = await runExtractorProcess(
    command,
    JSON.stringify(inventory),
    resolved.cwd ?? process.cwd(),
    resolved.timeoutMs ?? 120_000,
    resolved.env,
  );
  if (output.timedOut) {
    throw new Error(`extractor timed out after ${resolved.timeoutMs ?? 120_000}ms`);
  }
  if (output.exitCode !== 0) {
    throw new Error(
      `extractor exited with code ${output.exitCode ?? "null"}: ${output.stderr.trim() || output.stdout.trim()}`,
    );
  }
  const raw = extractJsonPayload(output.stdout);
  return hydrateIRWithInventory(raw, inventory);
}

const PRINCIPLE_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "from",
  "with",
  "into",
  "not",
  "before",
  "after",
  "your",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchRequiredPrinciples(text: string, principles: PrincipleIR[]): string[] {
  const lower = text.toLowerCase();
  const matched: string[] = [];
  for (const principle of principles) {
    const idLower = principle.id.toLowerCase();
    const slug = idLower.replace(/^principle-/, "");
    const spaced = slug.replace(/-/g, " ");
    if (lower.includes(idLower) || (spaced !== "" && lower.includes(spaced))) {
      matched.push(principle.id);
      continue;
    }
    const tokens = slug
      .split("-")
      .filter((token) => token.length >= 3 && !PRINCIPLE_STOPWORDS.has(token));
    if (tokens.length < 2) {
      continue;
    }
    const hits = tokens.filter((token) =>
      new RegExp(`\\b${escapeRegExp(token)}\\b`, "i").test(text),
    ).length;
    if (hits >= Math.min(2, tokens.length)) {
      matched.push(principle.id);
    }
  }
  return matched;
}

interface StepClassification {
  kind: StepKind;
  harnessRole: HarnessRole;
  skippable: boolean;
  shellExpectExit?: "zero" | "non_zero";
}

function classifyStepText(text: string): StepClassification {
  const skippable =
    /\boptional\b|\(optional\)|^optional:|\bskip if\b|\bif applicable\b|\bif not needed\b/i.test(text);
  const verificationKeyword =
    /\b(verify|verification|typecheck|type check|run tests|test suite|lint|build|prove it works|prove behavior|display the evidence|show me the evidence)\b/i.test(
      text,
    );
  const reproductionKeyword =
    /^\s*(reproduce|repro|binary-search the cause|write (?:a |the )?failing test)\b/i.test(text) ||
    (/\breproduce\b/i.test(text) && !verificationKeyword);
  if (reproductionKeyword && !verificationKeyword) {
    return {
      kind: "shell_verify",
      harnessRole: "verifier",
      skippable,
      shellExpectExit: "non_zero",
    };
  }
  if (
    /\b(human gate|human approval|owner approval|ask (the )?user|confirm with|sign[- ]?off|hand (it )?back|hand back|let me review|wait for (the )?(user|operator|human)|stop where the human|needs? (a )?person)\b/i.test(
      text,
    )
  ) {
    return { kind: "human_gate", harnessRole: "verifier", skippable };
  }
  if (/\b(cross[- ]?review|review|crucible|critique|interrogate|verdict|triage)\b/i.test(text)) {
    return { kind: "cross_review", harnessRole: "reviewer", skippable };
  }
  if (verificationKeyword) {
    return {
      kind: "shell_verify",
      harnessRole: "verifier",
      skippable,
      shellExpectExit: "zero",
    };
  }
  if (
    /\b(trace|investigate|investigation|read[- ]only|audit|research|explore|gather|inspect|diagnos|forensic|understand|locate|reconstruct)\b/i.test(
      text,
    )
  ) {
    return { kind: "read_only", harnessRole: "investigator", skippable };
  }
  if (/\b(architect|design|plan|shape)\b/i.test(text)) {
    return { kind: "write", harnessRole: "architect", skippable };
  }
  return { kind: "write", harnessRole: "implementer", skippable };
}

interface BulletItem {
  text: string;
  line: number;
}

function extractTopLevelBulletItems(content: string): BulletItem[] {
  const { body, bodyStartLine } = parseFrontmatter(content);
  const items: BulletItem[] = [];
  let fenceChar: string | null = null;
  const lines = body.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (fenceChar === null) {
      const opening = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (opening !== null) {
        fenceChar = (opening[1] ?? "`")[0] ?? "`";
        continue;
      }
    } else {
      const closing = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closing !== null && (closing[1] ?? "")[0] === fenceChar) {
        fenceChar = null;
      }
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    if (bullet !== null) {
      items.push({ text: (bullet[1] ?? "").trim(), line: index + bodyStartLine });
    }
  }
  return items;
}

function titleFromText(text: string, fallback: string): string {
  const cleaned = text
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") {
    return fallback;
  }
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned;
}

function fallbackStepsForPlaybook(
  playbookId: string,
  document: ScannedDocument,
  procedureCount: number,
  principles: PrincipleIR[],
): StepIR[] {
  const topLevelItems = document.numberedItems.filter((item) => item.indent === 0);
  const sourceItems =
    topLevelItems.length > 0
      ? topLevelItems
      : procedureCount > 0
        ? document.numberedItems.slice(0, procedureCount)
        : [];
  const bulletItems = sourceItems.length === 0 ? extractTopLevelBulletItems(document.content) : [];

  const rawSteps: Array<{
    text: string;
    line: number | null;
    title: string;
    classificationText?: string;
  }> = [];
  if (sourceItems.length > 0) {
    for (const item of sourceItems) {
      rawSteps.push({ text: item.text, line: item.line, title: titleFromText(item.text, "Step") });
    }
  } else if (bulletItems.length > 0) {
    for (const item of bulletItems) {
      rawSteps.push({
        text: item.text,
        line: item.line,
        title: titleFromText(item.text, "Step"),
      });
    }
  } else {
    const firstHeading = document.headings[0]?.text ?? document.title;
    rawSteps.push({
      text: document.content.trim() === "" ? firstHeading : document.content,
      line: document.headings[0]?.line ?? null,
      title: firstHeading,
      classificationText: firstHeading,
    });
  }

  const steps: StepIR[] = [];
  for (let index = 0; index < rawSteps.length; index += 1) {
    const raw = rawSteps[index];
    if (raw === undefined) {
      continue;
    }
    const stepId = `step-${index + 1}`;
    const classification = classifyStepText(raw.classificationText ?? raw.text);
    const nextStepId = index + 1 < rawSteps.length ? `step-${index + 2}` : null;
    const step: StepIR = {
      id: stepId,
      title: raw.title === "" ? `${playbookId} step ${index + 1}` : raw.title,
      sourceAnchor: raw.line === null ? document.path : `${document.path}#L${raw.line}`,
      kind: classification.kind,
      harnessRole: classification.harnessRole,
      instructions: raw.text,
      requiredPrinciples: matchRequiredPrinciples(raw.text, principles),
      skippable: classification.skippable,
      nextOnPass: nextStepId,
      nextOnFail: stepId,
      maxRetries: 1,
    };
    if (classification.kind === "shell_verify") {
      step.shellGate = {
        expectExit: classification.shellExpectExit ?? "zero",
        commandField: "command",
        timeoutMs: 120_000,
      };
    }
    steps.push(step);
  }
  return steps;
}

export function extractIRDeterministicFallback(inventory: UpstreamInventory): PstackIR {
  const principles: PrincipleIR[] = inventory.principles.map((principle) => ({
    id: principle.id,
    sourcePath: principle.path,
    sha256: principle.sha256,
    content: principle.content,
  }));

  const playbooks = inventory.playbooks.map((document) => {
    const steps = fallbackStepsForPlaybook(
      document.id,
      document,
      document.procedureCount,
      principles,
    );
    return {
      id: document.id,
      sourcePath: document.path,
      sha256: document.sha256,
      triggerDescription: deriveTriggerDescription(document),
      entryStepId: steps[0]?.id ?? "step-1",
      steps,
    };
  });

  return {
    schemaVersion: IR_SCHEMA_VERSION,
    upstreamCommit: inventory.upstreamCommit,
    generatedAt: new Date().toISOString(),
    principles,
    playbooks,
  };
}

export async function extractIR(
  inventory: UpstreamInventory,
  options?: string | ExtractIRWithAgentOptions,
): Promise<PstackIR> {
  return extractIRWithAgent(inventory, options);
}
