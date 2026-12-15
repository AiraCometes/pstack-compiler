import { isSafeIdentifier, type PstackIR, type PlaybookIR, type StepIR } from "../ir/schema.ts";
import type { UpstreamInventory, UpstreamPlaybook } from "../parser/markdown.ts";

export const VERIFICATION_ERROR_CODES = [
  "MISSING_PRINCIPLE",
  "MISSING_PLAYBOOK",
  "DIGEST_MISMATCH",
  "STEP_OMISSION_SUSPECTED",
  "UNSAFE_ID",
  "DUPLICATE_STEP_ID",
  "INVALID_ENTRY_STEP",
  "UNKNOWN_PRINCIPLE",
  "MISSING_SHELL_GATE",
  "UNKNOWN_NEXT_STEP",
  "ZERO_RETRY_SELF_LOOP",
  "UNREACHABLE_STEP",
  "NO_TERMINAL_STEP",
] as const;

export type VerificationErrorCode = (typeof VERIFICATION_ERROR_CODES)[number];

export interface VerificationError {
  code: VerificationErrorCode;
  message: string;
  playbookId?: string | undefined;
  stepId?: string | undefined;
}

export class IRVerificationError extends Error {
  readonly errors: VerificationError[];

  constructor(errors: VerificationError[]) {
    super(
      `IR verification failed with ${errors.length} error(s): ${errors
        .map((error) => `${error.code}: ${error.message}`)
        .join("; ")}`,
    );
    this.name = "IRVerificationError";
    this.errors = errors;
  }
}

function verificationError(
  code: VerificationErrorCode,
  message: string,
  details?: { playbookId?: string; stepId?: string },
): VerificationError {
  const error: VerificationError = { code, message };
  if (details?.playbookId !== undefined) {
    error.playbookId = details.playbookId;
  }
  if (details?.stepId !== undefined) {
    error.stepId = details.stepId;
  }
  return error;
}

function procedureCountOf(playbook: UpstreamPlaybook): number {
  if (typeof playbook.procedureCount === "number") {
    return playbook.procedureCount;
  }
  return playbook.numberedItems.filter((item) => item.indent === 0).length;
}

function verifyStepGraph(
  playbook: PlaybookIR,
  definedPrinciples: Set<string>,
  errors: VerificationError[],
): void {
  const stepIds = new Set<string>();
  const reportedDuplicates = new Set<string>();

  for (const step of playbook.steps) {
    if (!isSafeIdentifier(step.id)) {
      errors.push(
        verificationError(
          "UNSAFE_ID",
          `playbook ${playbook.id} step id ${JSON.stringify(step.id)} is not path-safe`,
          { playbookId: playbook.id, stepId: step.id },
        ),
      );
    }
    if (stepIds.has(step.id)) {
      if (!reportedDuplicates.has(step.id)) {
        reportedDuplicates.add(step.id);
        errors.push(
          verificationError(
            "DUPLICATE_STEP_ID",
            `playbook ${playbook.id} defines step id ${step.id} more than once`,
            { playbookId: playbook.id, stepId: step.id },
          ),
        );
      }
    } else {
      stepIds.add(step.id);
    }
  }

  const entryExists = stepIds.has(playbook.entryStepId);
  if (!entryExists) {
    errors.push(
      verificationError(
        "INVALID_ENTRY_STEP",
        `playbook ${playbook.id} entryStepId ${playbook.entryStepId} does not exist`,
        { playbookId: playbook.id, stepId: playbook.entryStepId },
      ),
    );
  }

  for (const step of playbook.steps) {
    for (const principleId of step.requiredPrinciples) {
      if (!definedPrinciples.has(principleId)) {
        errors.push(
          verificationError(
            "UNKNOWN_PRINCIPLE",
            `step ${step.id} in playbook ${playbook.id} references undefined principle ${principleId}`,
            { playbookId: playbook.id, stepId: step.id },
          ),
        );
      }
    }

    if (step.kind === "shell_verify" && step.shellGate === undefined) {
      errors.push(
        verificationError(
          "MISSING_SHELL_GATE",
          `shell_verify step ${step.id} in playbook ${playbook.id} has no shellGate`,
          { playbookId: playbook.id, stepId: step.id },
        ),
      );
    }

    for (const [field, target] of [
      ["nextOnPass", step.nextOnPass],
      ["nextOnFail", step.nextOnFail],
    ] as const) {
      if (target !== null && !stepIds.has(target)) {
        errors.push(
          verificationError(
            "UNKNOWN_NEXT_STEP",
            `step ${step.id} in playbook ${playbook.id} has ${field} pointing to missing step ${target}`,
            { playbookId: playbook.id, stepId: step.id },
          ),
        );
      }
    }

    const selfLoop = step.nextOnPass === step.id || step.nextOnFail === step.id;
    if (selfLoop && step.maxRetries <= 0) {
      errors.push(
        verificationError(
          "ZERO_RETRY_SELF_LOOP",
          `step ${step.id} in playbook ${playbook.id} loops to itself with maxRetries=${step.maxRetries}`,
          { playbookId: playbook.id, stepId: step.id },
        ),
      );
    }
  }

  if (!entryExists) {
    return;
  }

  const byId = new Map<string, StepIR>();
  for (const step of playbook.steps) {
    if (!byId.has(step.id)) {
      byId.set(step.id, step);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [playbook.entryStepId];
  while (queue.length > 0) {
    const currentId = queue.shift();
    if (currentId === undefined || visited.has(currentId)) {
      continue;
    }
    visited.add(currentId);
    const current = byId.get(currentId);
    if (current === undefined) {
      continue;
    }
    for (const next of [current.nextOnPass, current.nextOnFail]) {
      if (next !== null && stepIds.has(next) && !visited.has(next)) {
        queue.push(next);
      }
    }
  }

  for (const step of playbook.steps) {
    if (!visited.has(step.id)) {
      errors.push(
        verificationError(
          "UNREACHABLE_STEP",
          `step ${step.id} in playbook ${playbook.id} is unreachable from entryStepId ${playbook.entryStepId}`,
          { playbookId: playbook.id, stepId: step.id },
        ),
      );
    }
  }

  const reachableTerminal = [...visited].some((stepId) => byId.get(stepId)?.nextOnPass === null);
  if (!reachableTerminal) {
    errors.push(
      verificationError(
        "NO_TERMINAL_STEP",
        `playbook ${playbook.id} has no reachable terminal step (nextOnPass === null)`,
        { playbookId: playbook.id },
      ),
    );
  }
}

export function verifyIR(ir: PstackIR, inventory: UpstreamInventory): VerificationError[] {
  const errors: VerificationError[] = [];

  const upstreamPrinciples = new Map(
    inventory.principles.map((principle) => [principle.id, principle]),
  );
  const irPrinciples = new Map(ir.principles.map((principle) => [principle.id, principle]));

  for (const upstream of inventory.principles) {
    if (!irPrinciples.has(upstream.id)) {
      errors.push(
        verificationError(
          "MISSING_PRINCIPLE",
          `upstream principle ${upstream.id} (${upstream.path}) is missing from the IR`,
        ),
      );
    }
  }
  for (const principle of ir.principles) {
    const upstream = upstreamPrinciples.get(principle.id);
    if (upstream === undefined) {
      errors.push(
        verificationError(
          "DIGEST_MISMATCH",
          `IR principle ${principle.id} does not exist in the upstream inventory`,
        ),
      );
      continue;
    }
    if (principle.sha256 !== upstream.sha256 || principle.content !== upstream.content) {
      errors.push(
        verificationError(
          "DIGEST_MISMATCH",
          `IR principle ${principle.id} digest or content does not match upstream ${upstream.path}`,
        ),
      );
    }
  }

  const upstreamPlaybooks = new Map(
    inventory.playbooks.map((playbook) => [playbook.id, playbook]),
  );
  const irPlaybookIds = new Set(ir.playbooks.map((playbook) => playbook.id));
  for (const upstream of inventory.playbooks) {
    if (!irPlaybookIds.has(upstream.id)) {
      errors.push(
        verificationError(
          "MISSING_PLAYBOOK",
          `upstream playbook ${upstream.id} (${upstream.path}) is missing from the IR`,
        ),
      );
    }
  }

  const definedPrinciples = new Set(ir.principles.map((principle) => principle.id));

  for (const playbook of ir.playbooks) {
    if (!isSafeIdentifier(playbook.id)) {
      errors.push(
        verificationError(
          "UNSAFE_ID",
          `playbook id ${JSON.stringify(playbook.id)} is not path-safe`,
          { playbookId: playbook.id },
        ),
      );
    }
    const upstream = upstreamPlaybooks.get(playbook.id);
    if (upstream === undefined) {
      errors.push(
        verificationError(
          "DIGEST_MISMATCH",
          `IR playbook ${playbook.id} does not exist in the upstream inventory`,
          { playbookId: playbook.id },
        ),
      );
    } else {
      if (playbook.sha256 !== upstream.sha256) {
        errors.push(
          verificationError(
            "DIGEST_MISMATCH",
            `IR playbook ${playbook.id} digest does not match upstream ${upstream.path}`,
            { playbookId: playbook.id },
          ),
        );
      }
      const expectedSteps = procedureCountOf(upstream);
      if (playbook.steps.length < expectedSteps) {
        errors.push(
          verificationError(
            "STEP_OMISSION_SUSPECTED",
            `playbook ${playbook.id} has ${playbook.steps.length} step(s) but upstream has ${expectedSteps} numbered procedure item(s)`,
            { playbookId: playbook.id },
          ),
        );
      }
    }

    verifyStepGraph(playbook, definedPrinciples, errors);
  }

  return errors;
}

export function assertIRValid(ir: PstackIR, inventory: UpstreamInventory): void {
  const errors = verifyIR(ir, inventory);
  if (errors.length > 0) {
    throw new IRVerificationError(errors);
  }
}
