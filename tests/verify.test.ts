import { describe, expect, test } from "bun:test";
import { verifyIR } from "../src/compiler/verify.ts";
import { IR_SCHEMA_VERSION, type PstackIR, type StepIR } from "../src/ir/schema.ts";
import { sha256Hex } from "../src/parser/markdown.ts";
import type { UpstreamInventory } from "../src/parser/markdown.ts";

function makeInventory(procedureCount = 2): UpstreamInventory {
  const alphaContent = "---\nname: principle-alpha\n---\n\n# Alpha\n\nAlpha principle body.\n";
  const betaContent = "---\nname: principle-beta\n---\n\n# Beta\n\nBeta principle body.\n";
  const playbookContent = "### Feature\n\n1. Trace the subsystem.\n2. Verify the change.\n";
  const makeDoc = (pathValue: string, content: string, title: string) => ({
    path: pathValue,
    sha256: sha256Hex(content),
    content,
    frontmatter: { name: title },
    headings: [{ level: 3, text: title, line: 1, slug: title.toLowerCase() }],
    numberedItems: [],
    title,
  });
  const alpha = makeDoc("skills/principle-alpha/SKILL.md", alphaContent, "principle-alpha");
  const beta = makeDoc("skills/principle-beta/SKILL.md", betaContent, "principle-beta");
  const playbook = makeDoc("skills/poteto-mode/playbooks/feature.md", playbookContent, "Feature");
  return {
    root: "/tmp/upstream",
    upstreamCommit: "abc123",
    scannedAt: "2026-01-01T00:00:00.000Z",
    principles: [
      { ...alpha, id: "principle-alpha" },
      { ...beta, id: "principle-beta" },
    ],
    playbooks: [
      {
        ...playbook,
        id: "feature",
        procedureCount,
        numberedItems: [
          { ordinal: 1, text: "Trace the subsystem.", line: 3, indent: 0, raw: "1. Trace the subsystem." },
          { ordinal: 2, text: "Verify the change.", line: 4, indent: 0, raw: "2. Verify the change." },
        ],
      },
    ],
    rootDocs: [],
  };
}

function makeValidIR(inventory: UpstreamInventory): PstackIR {
  const alpha = inventory.principles[0];
  const beta = inventory.principles[1];
  const playbook = inventory.playbooks[0];
  if (alpha === undefined || beta === undefined || playbook === undefined) {
    throw new Error("fixture is incomplete");
  }
  const steps: StepIR[] = [
    {
      id: "step-1",
      title: "Trace",
      sourceAnchor: `${playbook.path}#L3`,
      kind: "read_only",
      harnessRole: "investigator",
      instructions: "Trace the subsystem.",
      requiredPrinciples: ["principle-alpha"],
      skippable: false,
      nextOnPass: "step-2",
      nextOnFail: null,
      maxRetries: 1,
    },
    {
      id: "step-2",
      title: "Verify",
      sourceAnchor: `${playbook.path}#L4`,
      kind: "shell_verify",
      harnessRole: "verifier",
      instructions: "Verify the change.",
      requiredPrinciples: ["principle-beta"],
      skippable: false,
      shellGate: { expectExit: "zero", commandField: "command", timeoutMs: 1000 },
      nextOnPass: null,
      nextOnFail: "step-1",
      maxRetries: 1,
    },
  ];
  return {
    schemaVersion: IR_SCHEMA_VERSION,
    upstreamCommit: inventory.upstreamCommit,
    generatedAt: "2026-01-01T00:00:00.000Z",
    principles: inventory.principles.map((principle) => ({
      id: principle.id,
      sourcePath: principle.path,
      sha256: principle.sha256,
      content: principle.content,
    })),
    playbooks: [
      {
        id: playbook.id,
        sourcePath: playbook.path,
        sha256: playbook.sha256,
        triggerDescription: "Feature work",
        entryStepId: "step-1",
        steps,
      },
    ],
  };
}

function codesFor(ir: PstackIR, inventory: UpstreamInventory): string[] {
  return verifyIR(ir, inventory).map((error) => error.code);
}

describe("verifyIR static verification", () => {
  test("accepts a valid, fully covered IR", () => {
    const inventory = makeInventory();
    expect(verifyIR(makeValidIR(inventory), inventory)).toEqual([]);
  });

  test("MISSING_PRINCIPLE when upstream principle is absent", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    ir.principles = ir.principles.filter((principle) => principle.id !== "principle-alpha");
    expect(codesFor(ir, inventory)).toContain("MISSING_PRINCIPLE");
  });

  test("MISSING_PLAYBOOK when upstream playbook is absent", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    ir.playbooks = [];
    expect(codesFor(ir, inventory)).toContain("MISSING_PLAYBOOK");
  });

  test("DIGEST_MISMATCH when principle content or digest differs", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const principle = ir.principles[0];
    if (principle === undefined) {
      throw new Error("missing principle fixture");
    }
    principle.content = "tampered";
    expect(codesFor(ir, inventory)).toContain("DIGEST_MISMATCH");
  });

  test("DIGEST_MISMATCH when playbook digest differs", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const playbook = ir.playbooks[0];
    if (playbook === undefined) {
      throw new Error("missing playbook fixture");
    }
    playbook.sha256 = "0".repeat(64);
    expect(codesFor(ir, inventory)).toContain("DIGEST_MISMATCH");
  });

  test("STEP_OMISSION_SUSPECTED when IR has fewer steps than upstream procedure items", () => {
    const inventory = makeInventory(3);
    const ir = makeValidIR(inventory);
    expect(codesFor(ir, inventory)).toContain("STEP_OMISSION_SUSPECTED");
  });

  test("UNSAFE_ID when playbook or step ids are not path-safe", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const playbook = ir.playbooks[0];
    if (playbook === undefined) {
      throw new Error("missing playbook fixture");
    }
    playbook.id = "../escape";
    expect(codesFor(ir, inventory)).toContain("UNSAFE_ID");

    const ir2 = makeValidIR(inventory);
    const step = ir2.playbooks[0]?.steps[0];
    if (step === undefined) {
      throw new Error("missing step fixture");
    }
    step.id = "../escape";
    expect(codesFor(ir2, inventory)).toContain("UNSAFE_ID");
  });

  test("DUPLICATE_STEP_ID when step ids collide", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const playbook = ir.playbooks[0];
    if (playbook === undefined) {
      throw new Error("missing playbook fixture");
    }
    const first = playbook.steps[0];
    const second = playbook.steps[1];
    if (first === undefined || second === undefined) {
      throw new Error("missing step fixture");
    }
    first.nextOnPass = null;
    first.nextOnFail = null;
    second.id = first.id;
    second.nextOnPass = null;
    second.nextOnFail = null;
    expect(codesFor(ir, inventory)).toContain("DUPLICATE_STEP_ID");
  });

  test("INVALID_ENTRY_STEP when entryStepId is not defined", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const playbook = ir.playbooks[0];
    if (playbook === undefined) {
      throw new Error("missing playbook fixture");
    }
    playbook.entryStepId = "does-not-exist";
    expect(codesFor(ir, inventory)).toContain("INVALID_ENTRY_STEP");
  });

  test("UNKNOWN_PRINCIPLE when requiredPrinciples references a missing principle", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const step = ir.playbooks[0]?.steps[0];
    if (step === undefined) {
      throw new Error("missing step fixture");
    }
    step.requiredPrinciples.push("principle-missing");
    expect(codesFor(ir, inventory)).toContain("UNKNOWN_PRINCIPLE");
  });

  test("MISSING_SHELL_GATE when shell_verify has no shellGate", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const step = ir.playbooks[0]?.steps[1];
    if (step === undefined) {
      throw new Error("missing step fixture");
    }
    delete step.shellGate;
    expect(codesFor(ir, inventory)).toContain("MISSING_SHELL_GATE");
  });

  test("UNKNOWN_NEXT_STEP when nextOnPass or nextOnFail points to a missing step", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const step = ir.playbooks[0]?.steps[0];
    if (step === undefined) {
      throw new Error("missing step fixture");
    }
    step.nextOnPass = "ghost";
    expect(codesFor(ir, inventory)).toContain("UNKNOWN_NEXT_STEP");

    const ir2 = makeValidIR(inventory);
    const step2 = ir2.playbooks[0]?.steps[0];
    if (step2 === undefined) {
      throw new Error("missing step fixture");
    }
    step2.nextOnFail = "ghost";
    expect(codesFor(ir2, inventory)).toContain("UNKNOWN_NEXT_STEP");
  });

  test("ZERO_RETRY_SELF_LOOP when a self-loop has maxRetries 0", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const step = ir.playbooks[0]?.steps[0];
    if (step === undefined) {
      throw new Error("missing step fixture");
    }
    step.nextOnFail = step.id;
    step.maxRetries = 0;
    expect(codesFor(ir, inventory)).toContain("ZERO_RETRY_SELF_LOOP");
  });

  test("UNREACHABLE_STEP when a step cannot be reached from entryStepId", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const playbook = ir.playbooks[0];
    if (playbook === undefined) {
      throw new Error("missing playbook fixture");
    }
    playbook.steps.push({
      id: "step-3",
      title: "Orphan",
      sourceAnchor: "fixture#L5",
      kind: "write",
      harnessRole: "implementer",
      instructions: "Orphan step.",
      requiredPrinciples: [],
      skippable: false,
      nextOnPass: null,
      nextOnFail: null,
      maxRetries: 1,
    });
    expect(codesFor(ir, inventory)).toContain("UNREACHABLE_STEP");
  });

  test("NO_TERMINAL_STEP when no reachable step has nextOnPass null", () => {
    const inventory = makeInventory();
    const ir = makeValidIR(inventory);
    const step = ir.playbooks[0]?.steps[1];
    if (step === undefined) {
      throw new Error("missing step fixture");
    }
    step.nextOnPass = "step-1";
    expect(codesFor(ir, inventory)).toContain("NO_TERMINAL_STEP");
  });
});
