import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await mkdtemp(join(tmpdir(), "sandboxd-mutation-"));
let child;
let exitCode = 1;

const ignoredDirectories = new Set([
  ".git",
  "node_modules",
  ".stryker-tmp",
  "reports",
]);

function isIncluded(path) {
  const relativePath = relative(repository, path);
  if (relativePath === "") return true;
  return !relativePath.split(sep).some((part) => ignoredDirectories.has(part));
}

async function removeTemporaryCopy() {
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function copyRepository() {
  await cp(repository, temporaryRoot, {
    recursive: true,
    filter: isIncluded,
  });

  // Keep the dependency install out of the disposable copy. Workspace links
  // inside node_modules remain relative and therefore resolve to the copied
  // packages, while the third-party packages are safely shared read-only.
  await symlink(join(repository, "node_modules"), join(temporaryRoot, "node_modules"), "dir");
}

function forwardSignal(signal) {
  if (child !== undefined && child.exitCode === null) {
    child.kill(signal);
  }
}

process.once("SIGINT", () => forwardSignal("SIGINT"));
process.once("SIGTERM", () => forwardSignal("SIGTERM"));

try {
  await copyRepository();
  const stryker = join(temporaryRoot, "node_modules", ".bin", "stryker");
  const args = [stryker, "run", "stryker.config.ts", ...process.argv.slice(2)];

  child = spawn(process.execPath, args, {
    cwd: temporaryRoot,
    env: { ...process.env, SANDBOXD_MUTATION_COPY: "1" },
    stdio: "inherit",
  });

  exitCode = await new Promise((resolveExit) => {
    child.once("error", (error) => {
      console.error(`Unable to start Stryker in disposable copy: ${error.message}`);
      resolveExit(1);
    });
    child.once("exit", (code, signal) => {
      resolveExit(code ?? (signal === "SIGINT" ? 130 : 1));
    });
  });
} finally {
  if (exitCode === 0) {
    await removeTemporaryCopy();
  } else {
    console.error(`Mutation run failed; disposable copy retained at ${temporaryRoot}`);
  }
}

process.exitCode = exitCode;
