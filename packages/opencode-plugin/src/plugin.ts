import type { Plugin, ToolContext } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import {
  connect,
  defaultSocketPath,
  readGrant,
  type ClientControl,
} from "@sandboxd/client";
import type { BackendCapabilities, CommandInfo, CommandOutput, ExecRequest } from "@sandboxd/protocol";

import {
  commandOperationId,
  SandboxdSessionManager,
  type SandboxSessionContext,
} from "./session-manager.js";
import {
  createSandboxdBashTool,
  createSandboxdEditTool,
  createSandboxdGlobTool,
  createSandboxdGrepTool,
  createSandboxdLsTool,
  createSandboxdReadTool,
  createSandboxdWriteTool,
  sandboxdSystemPromptTransform,
} from "./tools.js";

export const SANDBOXD_CAPABILITIES_TOOL = "sandboxd_capabilities";
export const SANDBOXD_RUN_TOOL = "sandboxd_run";
export const SANDBOXD_URL_ENV_VAR = "SANDBOXD_URL";

type SandboxdCommandMetadata = {
  state: CommandInfo["state"];
  exitCode?: number;
  retention: CommandOutput["retention"];
};

export interface SandboxdPluginConnection {
  authenticate(grant: string): Promise<ClientControl>;
  capabilities(control: ClientControl): Promise<BackendCapabilities>;
  close(): void;
}

export interface SandboxdPluginDependencies {
  readonly env: NodeJS.ProcessEnv;
  readonly connect: (options: {
    readonly socketPath?: string;
    readonly url?: string;
  }) => SandboxdPluginConnection;
  readonly readGrant: (env: NodeJS.ProcessEnv) => string;
  readonly defaultSocketPath: (env: NodeJS.ProcessEnv) => string;
}

const defaultDependencies: SandboxdPluginDependencies = {
  env: process.env,
  connect: (options) => {
    const connection = connect(options);
    return {
      authenticate: (grant) => connection.authenticate(grant),
      capabilities: (control) => connection.capabilities(control),
      close: () => connection.close(),
    };
  },
  readGrant,
  defaultSocketPath,
};

function connectionOptions(
  dependencies: SandboxdPluginDependencies,
): { readonly socketPath: string } | { readonly url: string } {
  const url = dependencies.env[SANDBOXD_URL_ENV_VAR];
  return url === undefined || url.length === 0
    ? { socketPath: dependencies.defaultSocketPath(dependencies.env) }
    : { url };
}

export function createSandboxdCapabilitiesTool(
  dependencies: SandboxdPluginDependencies = defaultDependencies,
) {
  return tool({
    description:
      "Connect to the local sandboxd daemon and report its backend capabilities and limits.",
    args: {},
    async execute(_args: Record<string, never>, context: ToolContext): Promise<string> {
      context.metadata({ title: "sandboxd capabilities" });
      const connection = dependencies.connect(connectionOptions(dependencies));
      try {
        const grant = dependencies.readGrant(dependencies.env);
        const control = await connection.authenticate(grant);
        const capabilities = await connection.capabilities(control);
        return JSON.stringify(capabilities, null, 2);
      } finally {
        connection.close();
      }
    },
  });
}

function sessionContext(context: ToolContext, projectId: string): SandboxSessionContext {
  return {
    projectId,
    sessionId: context.sessionID,
    worktree: context.worktree ?? context.directory,
  };
}

function commandOutputText(
  output: { stdout: string; stderr: string },
  info: { state: string; exitCode?: number | undefined },
): string {
  const status = info.exitCode === undefined
    ? `state: ${info.state}`
    : `state: ${info.state}, exit code: ${info.exitCode}`;
  const body = output.stderr.length === 0
    ? output.stdout
    : output.stdout.length === 0
      ? output.stderr
      : `${output.stdout}\n${output.stderr}`;
  return `[${status}]\n${body}`;
}

export function createSandboxdRunTool(
  manager: SandboxdSessionManager,
  projectId: string,
) {
  return tool({
    description:
      "Run a shell command inside this OpenCode session's sandbox. The command runs as /bin/sh -lc from /workspace.",
    args: {
      command: tool.schema.string().min(1).max(128 * 1024),
      timeoutSeconds: tool.schema.number().int().min(1).max(1800).optional(),
    },
    async execute(args, context: ToolContext) {
      const managed = await manager.get(sessionContext(context, projectId));
      context.metadata({
        title: "sandboxd command",
        metadata: { sandboxId: managed.info.sessionId },
      });
      const operationId = commandOperationId(sessionContext(context, projectId));
      const request: ExecRequest = {
        operationId,
        argv: ["/bin/sh", "-lc", args.command],
        cwd: "/workspace",
      };
      if (args.timeoutSeconds !== undefined) request.timeoutSeconds = args.timeoutSeconds;
      const started = await managed.session.startCommand(request);
      const onAbort = () => {
        void started.command.cancel(commandOperationId(sessionContext(context, projectId))).catch(() => undefined);
      };
      context.abort.addEventListener("abort", onAbort, { once: true });
      if (context.abort.aborted) onAbort();
      let info: CommandInfo;
      let output: CommandOutput;
      try {
        info = await started.command.wait();
        output = await started.command.readOutput({ maxBytes: 1024 * 1024 });
      } finally {
        context.abort.removeEventListener("abort", onAbort);
      }
      const metadata: SandboxdCommandMetadata = {
        state: info.state,
        retention: output.retention,
      };
      if (info.exitCode !== undefined) metadata.exitCode = info.exitCode;
      return {
        title: `sandboxd command ${info.state}`,
        output: commandOutputText(output, info),
        metadata,
      };
    },
  });
}

export interface SandboxdOpenCodePluginOptions {
  readonly projectId: string;
}

export function createSandboxdPlugin(
  dependencies: SandboxdPluginDependencies = defaultDependencies,
): Plugin {
  return async (input) => {
    const connection = dependencies.connect(connectionOptions(dependencies));
    const manager = new SandboxdSessionManager(dependencies, connection);
    const projectId = input.project.id;
    return {
      tool: {
        [SANDBOXD_CAPABILITIES_TOOL]: createSandboxdCapabilitiesTool(dependencies),
        [SANDBOXD_RUN_TOOL]: createSandboxdRunTool(manager, projectId),
        // Reuse OpenCode's standard names so the agent's normal repository
        // workflow remains guest-only. Every tool resolves the session by its
        // durable tags through the same manager.
        bash: createSandboxdBashTool(manager, projectId),
        read: createSandboxdReadTool(manager, projectId),
        write: createSandboxdWriteTool(manager, projectId),
        edit: createSandboxdEditTool(manager, projectId),
        ls: createSandboxdLsTool(manager, projectId),
        glob: createSandboxdGlobTool(manager, projectId),
        grep: createSandboxdGrepTool(manager, projectId),
      },
      "experimental.chat.system.transform": async (_input, output) => {
        sandboxdSystemPromptTransform(_input, output);
      },
      event: async ({ event }) => {
        if (event.type !== "session.deleted") return;
        await manager.destroy({ projectId, sessionId: event.properties.info.id });
      },
      // The OpenCode process is not the owner of sandbox lifetime. In
      // particular, process exit must not stop or destroy a retained sandbox.
      dispose: async () => manager.close(),
    };
  };
}

const sandboxdPlugin = createSandboxdPlugin();

export default sandboxdPlugin;
