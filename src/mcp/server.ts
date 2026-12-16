#!/usr/bin/env bun
import { createInterface } from "node:readline";
import { PstackController, type PstackToolResult } from "./controller.ts";

export interface PstackMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const PSTACK_MCP_TOOLS: PstackMcpToolDefinition[] = [
  {
    name: "pstack_list_playbooks",
    description:
      "List the compiled pstack playbooks available to the deterministic pstack controller.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "pstack_start",
    description:
      "Start a deterministic pstack playbook run. Call this after poteto-mode selects one of the pstack playbooks instead of executing the playbook steps manually. It returns only the current step and enforces boundaries, gates, retries and step order through pstack_submit.",
    inputSchema: {
      type: "object",
      properties: {
        playbook: {
          type: "string",
          description: "Selected pstack playbook id, for example feature or bug-fix.",
        },
        task: {
          type: "string",
          description: "The user's task statement, including constraints and done checks.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the target repository checkout.",
        },
      },
      required: ["playbook", "task", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "pstack_submit",
    description:
      "Submit the StepEnvelope for the currently returned pstack step. Only a valid submission advances the deterministic state machine and returns the next step. For human_gate steps, ask the user in the chat UI first and submit PASS or FAIL after their explicit answer.",
    inputSchema: {
      type: "object",
      properties: {
        runId: {
          type: "string",
          description: "The runId returned by pstack_start.",
        },
        envelope: {
          oneOf: [
            { type: "object" },
            { type: "string", description: "Raw StepEnvelope JSON string." },
          ],
          description:
            'StepEnvelope: {"status":"PASS"|"FAIL"|"SKIP","skipReason"?:string,"summary":string,"artifacts":object,"findings":string[]}',
        },
        status: { type: "string", description: "Optional shorthand instead of envelope." },
        summary: { type: "string" },
        artifacts: { type: "object" },
        findings: { type: "array", items: { type: "string" } },
        skipReason: { type: "string" },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "pstack_status",
    description: "Inspect the current step or final result of a pstack run.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
];

export function isMcpRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidArguments(message: string): PstackToolResult {
  return { ok: false, error: { code: "INVALID_ARGUMENTS", message } };
}

export async function callPstackTool(
  controller: PstackController,
  name: string,
  rawArguments: unknown,
): Promise<{ result: PstackToolResult; isError: boolean }> {
  const args = rawArguments === undefined ? {} : rawArguments;
  if (!isMcpRecord(args)) {
    return { result: invalidArguments("tool arguments must be an object"), isError: true };
  }
  try {
    if (name === "pstack_list_playbooks") {
      return { result: await controller.listPlaybooks(), isError: false };
    }
    if (name === "pstack_start") {
      if (
        typeof args.playbook !== "string" ||
        typeof args.task !== "string" ||
        typeof args.cwd !== "string"
      ) {
        return {
          result: invalidArguments("pstack_start requires playbook, task and cwd strings"),
          isError: true,
        };
      }
      return {
        result: await controller.start({
          playbook: args.playbook,
          task: args.task,
          cwd: args.cwd,
        }),
        isError: false,
      };
    }
    if (name === "pstack_submit") {
      if (typeof args.runId !== "string") {
        return { result: invalidArguments("pstack_submit requires runId"), isError: true };
      }
      const submitArgs: Record<string, unknown> = { runId: args.runId };
      for (const field of [
        "envelope",
        "status",
        "summary",
        "artifacts",
        "findings",
        "skipReason",
      ]) {
        if (args[field] !== undefined) {
          submitArgs[field] = args[field];
        }
      }
      return {
        result: await controller.submit(
          submitArgs as { runId: string; envelope?: unknown; [key: string]: unknown },
        ),
        isError: false,
      };
    }
    if (name === "pstack_status") {
      if (typeof args.runId !== "string") {
        return { result: invalidArguments("pstack_status requires runId"), isError: true };
      }
      return { result: await controller.status({ runId: args.runId }), isError: false };
    }
    return {
      result: { ok: false, error: { code: "UNKNOWN_TOOL", message: `unknown tool ${name}` } },
      isError: true,
    };
  } catch (error) {
    return {
      result: {
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      },
      isError: true,
    };
  }
}

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export function buildInitializeResult(requestedVersion: unknown): Record<string, unknown> {
  const requested = typeof requestedVersion === "string" ? requestedVersion : "";
  return {
    protocolVersion: MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : MCP_SUPPORTED_PROTOCOL_VERSIONS[0],
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "pstack-compiler", version: "0.1.0" },
    instructions:
      "pstack-compiler deterministic controller. When using t3-pstack poteto-mode, after selecting a playbook call pstack_start with playbook, task and cwd. Do not execute playbook steps manually: execute only the returned step and call pstack_submit with its StepEnvelope. The server enforces step order, Git boundary locks, shell gates, SKIP validation, retries and terminal transitions.",
  };
}

export async function handleMcpMessage(
  controller: PstackController,
  message: unknown,
): Promise<Record<string, unknown> | null> {
  if (!isMcpRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: isMcpRecord(message) && message.id !== undefined ? message.id : null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  const id = message.id;
  const isNotification = id === undefined;
  const method = message.method;
  const params = isMcpRecord(message.params) ? message.params : {};

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: buildInitializeResult(params.protocolVersion),
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id: id ?? null, result: {} };
  }
  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: { tools: PSTACK_MCP_TOOLS },
    };
  }
  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const rawArguments = params.arguments ?? params.args;
    const { result, isError } = await callPstackTool(controller, toolName, rawArguments);
    if (isNotification) {
      return null;
    }
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError,
      },
    };
  }
  if (isNotification) {
    return null;
  }
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export interface RunMcpServerOptions {
  controller?: PstackController;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export async function runMcpServer(options: RunMcpServerOptions = {}): Promise<void> {
  const controller = options.controller ?? new PstackController();
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const write = (message: Record<string, unknown>): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };
  const reader = createInterface({ input, crlfDelay: Infinity });
  let chain: Promise<void> = Promise.resolve();
  reader.on("line", (line) => {
    chain = chain.then(async () => {
      const trimmed = line.trim();
      if (trimmed === "") {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        write({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      const response = await handleMcpMessage(controller, parsed);
      if (response !== null) {
        write(response);
      }
    });
  });
  await new Promise<void>((resolve) => {
    reader.on("close", () => {
      void chain.then(() => resolve());
    });
  });
}

if (import.meta.main) {
  void runMcpServer().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
