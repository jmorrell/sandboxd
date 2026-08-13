import { posix as path } from "node:path";
import { randomUUID } from "node:crypto";

import { tool, type ToolContext, type ToolDefinition, type ToolResult } from "@opencode-ai/plugin";
import type { ClientSession } from "@sandboxd/client";
import type { CommandInfo, CommandOutput, ExecRequest } from "@sandboxd/protocol";
import { MAX_FILE_BYTES } from "@sandboxd/protocol";

import {
  commandOperationId,
  type ManagedSandbox,
  type SandboxSessionContext,
  type SandboxdSessionManager,
} from "./session-manager.js";

const WORKSPACE = "/workspace";
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_SEARCH_RESULTS = 10_000;

type SandboxResolver = Pick<SandboxdSessionManager, "get">;

export function guestPath(value: string | undefined, label = "path"): string {
  const input = value === undefined || value.length === 0 ? WORKSPACE : value;
  const absolute = input.startsWith("/")
    ? input
    : path.join(WORKSPACE, input);
  const normalized = path.normalize(absolute);
  if (normalized !== WORKSPACE && !normalized.startsWith(`${WORKSPACE}/`)) {
    throw new Error(`${label} must stay inside ${WORKSPACE}`);
  }
  if (normalized.split("/").includes(".sandboxd")) {
    throw new Error(`${label} may not address the reserved .sandboxd directory`);
  }
  return normalized;
}

function contextFor(context: ToolContext, projectId: string): SandboxSessionContext {
  return {
    projectId,
    sessionId: context.sessionID,
    worktree: context.worktree ?? context.directory,
  };
}

function commandPath(value: string | undefined, label = "path"): string {
  const absolute = guestPath(value, label);
  return absolute === WORKSPACE ? "." : path.relative(WORKSPACE, absolute);
}

function status(info: Pick<CommandInfo, "state" | "exitCode">): string {
  return info.exitCode === undefined
    ? `state: ${info.state}`
    : `state: ${info.state}, exit code: ${info.exitCode}`;
}

function outputText(output: Pick<CommandOutput, "stdout" | "stderr">): string {
  if (output.stderr.length === 0) return output.stdout;
  if (output.stdout.length === 0) return output.stderr;
  return `${output.stdout}\n${output.stderr}`;
}

function commandOperation(context: ToolContext, projectId: string): string {
  return commandOperationId(contextFor(context, projectId));
}

async function runCommand(
  session: ClientSession,
  request: ExecRequest,
  context: ToolContext,
  options: { readonly wait?: boolean } = {},
): Promise<{ readonly info: CommandInfo; readonly output?: CommandOutput }> {
  const started = await session.startCommand(request);
  const cancel = () => {
    void started.command.cancel(`opencode.cancel.${randomUUID()}`).catch(() => undefined);
  };
  context.abort.addEventListener("abort", cancel, { once: true });
  if (context.abort.aborted) cancel();
  try {
    if (options.wait === false) return { info: started.info };
    const info = await started.command.wait();
    const output = await started.command.readOutput({ maxBytes: MAX_OUTPUT_BYTES });
    return { info, output };
  } finally {
    context.abort.removeEventListener("abort", cancel);
  }
}

function commandResult(
  title: string,
  result: { readonly info: CommandInfo; readonly output?: CommandOutput },
): ToolResult {
  const body = result.output === undefined ? "command started" : outputText(result.output);
  const metadata = result.info.exitCode === undefined
    ? { commandId: result.info.commandId, state: result.info.state }
    : { commandId: result.info.commandId, state: result.info.state, exitCode: result.info.exitCode };
  return {
    title,
    output: `[${status(result.info)}]\n${body}`,
    metadata,
  };
}

function sessionFor(
  manager: SandboxResolver,
  context: ToolContext,
  projectId: string,
): Promise<ManagedSandbox> {
  return manager.get(contextFor(context, projectId));
}

export function createSandboxdBashTool(manager: SandboxResolver, projectId: string): ToolDefinition {
  return tool({
    description: "Execute a shell command in the OpenCode session sandbox, from /workspace.",
    args: {
      command: tool.schema.string().min(1).max(128 * 1024),
      timeout: tool.schema.number().int().min(1_000).max(1_800_000).optional(),
      workdir: tool.schema.string().optional(),
      background: tool.schema.boolean().optional(),
    },
    async execute(args, context) {
      const managed = await sessionFor(manager, context, projectId);
      const request: ExecRequest = {
        operationId: commandOperation(context, projectId),
        argv: ["/bin/sh", "-lc", args.command],
        cwd: guestPath(args.workdir, "workdir"),
      };
      if (args.timeout !== undefined) request.timeoutSeconds = Math.ceil(args.timeout / 1000);
      const result = await runCommand(managed.session, request, context, {
        wait: args.background !== true,
      });
      context.metadata({ title: "sandboxd bash", metadata: { sandboxId: managed.info.sessionId } });
      return commandResult(args.background === true ? "sandboxd bash started" : "sandboxd bash", result);
    },
  });
}

export function createSandboxdReadTool(manager: SandboxResolver, projectId: string): ToolDefinition {
  return tool({
    description: "Read a text file from the session sandbox. Paths are relative to /workspace.",
    args: {
      filePath: tool.schema.string().min(1),
      offset: tool.schema.number().int().min(0).optional(),
      limit: tool.schema.number().int().min(1).max(MAX_FILE_BYTES).optional(),
    },
    async execute(args, context) {
      const managed = await sessionFor(manager, context, projectId);
      const bytes = await managed.session.readFile({ path: guestPath(args.filePath, "filePath") });
      let output = new TextDecoder().decode(bytes);
      if (args.offset !== undefined || args.limit !== undefined) {
        const lines = output.split("\n");
        output = lines.slice(args.offset ?? 0, args.limit === undefined ? undefined : (args.offset ?? 0) + args.limit).join("\n");
      }
      context.metadata({ title: "sandboxd read", metadata: { sandboxId: managed.info.sessionId } });
      return output;
    },
  });
}

export function createSandboxdWriteTool(manager: SandboxResolver, projectId: string): ToolDefinition {
  return tool({
    description: "Write a text file into the session sandbox. Paths are relative to /workspace.",
    args: {
      filePath: tool.schema.string().min(1),
      content: tool.schema.string().max(MAX_FILE_BYTES),
    },
    async execute(args, context) {
      const data = new TextEncoder().encode(args.content);
      if (data.byteLength > MAX_FILE_BYTES) throw new Error(`content must be at most ${MAX_FILE_BYTES} bytes`);
      const managed = await sessionFor(manager, context, projectId);
      const filePath = guestPath(args.filePath, "filePath");
      await ensureDirectory(
        managed.session,
        commandPath(path.dirname(filePath), "filePath"),
        context,
        projectId,
      );
      await managed.session.writeFile({
        operationId: commandOperation(context, projectId),
        path: filePath,
        data,
      });
      context.metadata({ title: "sandboxd write", metadata: { sandboxId: managed.info.sessionId } });
      return `Wrote ${data.byteLength} bytes to ${filePath}`;
    },
  });
}

async function ensureDirectory(
  session: ClientSession,
  directory: string,
  context: ToolContext,
  projectId: string,
): Promise<void> {
  const result = await runCommand(session, {
    operationId: commandOperation(context, projectId),
    argv: ["/bin/mkdir", "-p", "--", directory],
    cwd: WORKSPACE,
  }, context);
  if (result.info.exitCode !== 0) {
    throw new Error(`could not create directory ${directory}: ${status(result.info)}`);
  }
}

export function createSandboxdEditTool(manager: SandboxResolver, projectId: string): ToolDefinition {
  return tool({
    description: "Replace text in one file in the session sandbox, with an atomic write.",
    args: {
      filePath: tool.schema.string().min(1),
      oldString: tool.schema.string().min(1),
      newString: tool.schema.string(),
      replaceAll: tool.schema.boolean().optional(),
    },
    async execute(args, context) {
      const managed = await sessionFor(manager, context, projectId);
      const filePath = guestPath(args.filePath, "filePath");
      const bytes = await managed.session.readFile({ path: filePath });
      const content = new TextDecoder().decode(bytes);
      const occurrences = countOccurrences(content, args.oldString);
      if (occurrences === 0) throw new Error(`oldString was not found in ${filePath}`);
      if (occurrences > 1 && args.replaceAll !== true) {
        throw new Error(`oldString occurs ${occurrences} times in ${filePath}; set replaceAll to edit all occurrences`);
      }
      const replacement = args.replaceAll === true
        ? content.split(args.oldString).join(args.newString)
        : content.replace(args.oldString, args.newString);
      const data = new TextEncoder().encode(replacement);
      if (data.byteLength > MAX_FILE_BYTES) throw new Error(`result must be at most ${MAX_FILE_BYTES} bytes`);
      await managed.session.writeFile({
        operationId: commandOperation(context, projectId),
        path: filePath,
        data,
      });
      context.metadata({ title: "sandboxd edit", metadata: { sandboxId: managed.info.sessionId } });
      return `Edited ${filePath}`;
    },
  });
}

export function createSandboxdLsTool(manager: SandboxResolver, projectId: string): ToolDefinition {
  return commandSearchTool(manager, projectId, "ls", ({ path: value, depth }) => ({
    argv: depth === undefined
      ? ["/bin/ls", "-la", commandPath(value)]
      : ["/usr/bin/find", commandPath(value), "-maxdepth", String(depth), "-print"],
    cwd: WORKSPACE,
  }), {
    path: tool.schema.string().optional(),
    depth: tool.schema.number().int().min(0).max(10).optional(),
  });
}

export function createSandboxdGlobTool(manager: SandboxResolver, projectId: string): ToolDefinition {
  return commandSearchTool(manager, projectId, "glob", ({ pattern, path: value }) => ({
    argv: ["/usr/bin/find", commandPath(value), "-type", "f", "-name", pattern ?? ""],
    cwd: WORKSPACE,
  }), {
    pattern: tool.schema.string().min(1).max(512),
    path: tool.schema.string().optional(),
  });
}

export function createSandboxdGrepTool(manager: SandboxResolver, projectId: string): ToolDefinition {
  return commandSearchTool(manager, projectId, "grep", ({ pattern, path: value, include }) => ({
    argv: include === undefined
      ? ["/bin/grep", "-R", "-n", "--", pattern ?? "", commandPath(value)]
      : ["/bin/grep", "-R", "-n", "--include", include, "--", pattern ?? "", commandPath(value)],
    cwd: WORKSPACE,
  }), {
    pattern: tool.schema.string().min(1).max(512),
    path: tool.schema.string().optional(),
    include: tool.schema.string().max(512).optional(),
  });
}

type CommandSearchArgs = {
  readonly pattern?: string;
  readonly path?: string;
  readonly include?: string;
  readonly depth?: number;
};
type CommandBuilder = (args: CommandSearchArgs) => { readonly argv: string[]; readonly cwd: string };
type ToolArgs = Parameters<typeof tool>[0]["args"];

function commandSearchTool(
  manager: SandboxResolver,
  projectId: string,
  name: string,
  build: CommandBuilder,
  args: ToolArgs,
): ToolDefinition {
  return tool({
    description: `Run ${name} inside the session sandbox. Results are bounded to protect the agent session.`,
    args,
    async execute(rawArgs, context) {
      const managed = await sessionFor(manager, context, projectId);
      const built = build(rawArgs as CommandSearchArgs);
      const result = await runCommand(managed.session, {
        operationId: commandOperation(context, projectId),
        argv: built.argv,
        cwd: built.cwd,
      }, context);
      const output = result.output === undefined ? "" : outputText(result.output);
      const lines = output.split("\n");
      const bounded = lines.length > MAX_SEARCH_RESULTS
        ? `${lines.slice(0, MAX_SEARCH_RESULTS).join("\n")}\n(truncated after ${MAX_SEARCH_RESULTS} lines)`
        : output;
      return {
        title: `sandboxd ${name}`,
        output: `[${status(result.info)}]\n${bounded || "(no matches)"}`,
        metadata: { commandId: result.info.commandId, state: result.info.state },
      };
    },
  });
}

function countOccurrences(value: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = value.indexOf(needle, offset);
    if (index < 0) return count;
    count += 1;
    offset = index + needle.length;
  }
}

export function sandboxdSystemPromptTransform(_input: { readonly sessionID?: string }, output: { readonly system: string[] }): void {
  output.system.push([
    "## sandboxd guest workspace",
    "This OpenCode session runs in an isolated sandbox.",
    "All shell commands, file reads, writes, edits, and searches run inside the guest.",
    "Use /workspace as the repository root. Host filesystem paths are unavailable and must not be used.",
  ].join("\n"));
}

export { MAX_OUTPUT_BYTES };
