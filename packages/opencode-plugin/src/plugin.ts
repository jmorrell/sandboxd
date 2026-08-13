import type { Plugin, ToolContext } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import {
  connect,
  defaultSocketPath,
  readGrant,
  type ClientControl,
} from "@sandboxd/client";
import type { BackendCapabilities } from "@sandboxd/protocol";

export const SANDBOXD_CAPABILITIES_TOOL = "sandboxd_capabilities";
export const SANDBOXD_URL_ENV_VAR = "SANDBOXD_URL";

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

export function createSandboxdPlugin(
  dependencies: SandboxdPluginDependencies = defaultDependencies,
): Plugin {
  return async () => ({
    tool: {
      [SANDBOXD_CAPABILITIES_TOOL]: createSandboxdCapabilitiesTool(dependencies),
    },
  });
}

const sandboxdPlugin = createSandboxdPlugin();

export default sandboxdPlugin;
