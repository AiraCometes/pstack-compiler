import { z } from "zod";

export const IR_SCHEMA_VERSION = "1.0";

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export function isSafeIdentifier(value: string): boolean {
  return value !== "." && value !== ".." && SAFE_IDENTIFIER_PATTERN.test(value);
}

export const STEP_KIND_VALUES = [
  "read_only",
  "write",
  "shell_verify",
  "cross_review",
  "human_gate",
] as const;
export type StepKind = (typeof STEP_KIND_VALUES)[number];

export const HARNESS_ROLE_VALUES = [
  "investigator",
  "architect",
  "implementer",
  "reviewer",
  "verifier",
] as const;
export type HarnessRole = (typeof HARNESS_ROLE_VALUES)[number];

export const stepKindSchema = z.enum(STEP_KIND_VALUES);
export const harnessRoleSchema = z.enum(HARNESS_ROLE_VALUES);

export const shellGateSchema = z.object({
  expectExit: z.enum(["zero", "non_zero"]),
  commandField: z.string().min(1),
  timeoutMs: z.number().int().positive(),
});
export type ShellGate = z.infer<typeof shellGateSchema>;

export const principleIRSchema = z.object({
  id: z.string().min(1),
  sourcePath: z.string(),
  sha256: z.string(),
  content: z.string(),
});
export type PrincipleIR = z.infer<typeof principleIRSchema>;

export const stepIRSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  sourceAnchor: z.string(),
  kind: stepKindSchema,
  harnessRole: harnessRoleSchema,
  instructions: z.string(),
  requiredPrinciples: z.array(z.string()),
  skippable: z.boolean(),
  shellGate: shellGateSchema.optional(),
  nextOnPass: z.string().nullable(),
  nextOnFail: z.string().nullable(),
  maxRetries: z.number().int().min(0),
});
export type StepIR = z.infer<typeof stepIRSchema>;

export const playbookIRSchema = z.object({
  id: z.string().min(1),
  sourcePath: z.string(),
  sha256: z.string(),
  triggerDescription: z.string(),
  entryStepId: z.string(),
  steps: z.array(stepIRSchema),
});
export type PlaybookIR = z.infer<typeof playbookIRSchema>;

export const pstackIRSchema = z.object({
  schemaVersion: z.string().min(1),
  upstreamCommit: z.string(),
  generatedAt: z.string(),
  principles: z.array(principleIRSchema),
  playbooks: z.array(playbookIRSchema),
});
export type PstackIR = z.infer<typeof pstackIRSchema>;

export const STEP_STATUS_VALUES = ["PASS", "FAIL", "SKIP"] as const;
export type StepStatus = (typeof STEP_STATUS_VALUES)[number];

export const stepEnvelopeSchema = z.object({
  status: z.enum(STEP_STATUS_VALUES),
  skipReason: z.string().optional(),
  summary: z.string(),
  artifacts: z.record(z.unknown()),
  findings: z.array(z.string()),
});
export type StepEnvelope = z.infer<typeof stepEnvelopeSchema>;

export type EnvelopeParseResult =
  | { ok: true; envelope: StepEnvelope }
  | { ok: false; error: string };

export function parseStepEnvelope(raw: string): EnvelopeParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `response is not valid JSON: ${reason}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "response must be a JSON object envelope" };
  }
  const result = stepEnvelopeSchema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      error: `response does not match StepEnvelope: ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    };
  }
  return { ok: true, envelope: result.data };
}

export function parsePstackIR(raw: unknown): PstackIR {
  return pstackIRSchema.parse(raw);
}
