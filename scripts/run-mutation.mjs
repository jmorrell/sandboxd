import {
  cp,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await mkdtemp(join(tmpdir(), "sandboxd-mutation-"));
const temporaryRootCanonical = await realpath(temporaryRoot);
let child;
let exitCode = 1;
let childStarted = false;
let receivedSignal;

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

function signalExitCode(signal) {
  return signal === "SIGINT" ? 130 : 143;
}

async function assertNoRepositorySymlinks(directory) {
  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (!isIncluded(path)) continue;

    if (entry.isSymbolicLink()) {
      throw new Error(
        `Refusing mutation run because repository path is a symlink: ${relative(repository, path)}`,
      );
    }

    if (entry.isDirectory()) {
      await assertNoRepositorySymlinks(path);
    }
  }
}

async function workspacePackages() {
  const packagesDirectory = join(repository, "packages");
  const entries = await readdir(packagesDirectory, { withFileTypes: true });
  const packages = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const directory = join(packagesDirectory, entry.name);
    const packageJson = JSON.parse(
      await readFile(join(directory, "package.json"), "utf8"),
    );
    packages.push({
      directory,
      name: packageJson.name,
    });
  }

  return packages;
}

function nodeModulesPath(nodeModules, packageName) {
  return join(nodeModules, ...packageName.split("/"));
}

async function rebuildWorkspaceLinks() {
  const nodeModules = join(temporaryRoot, "node_modules");

  for (const workspacePackage of await workspacePackages()) {
    const link = nodeModulesPath(nodeModules, workspacePackage.name);
    await rm(link, { recursive: true, force: true });
    await mkdir(dirname(link), { recursive: true });

    const temporaryPackage = join(
      temporaryRoot,
      relative(repository, workspacePackage.directory),
    );
    await symlink(relative(dirname(link), temporaryPackage), link, "dir");
  }
}

async function assertTemporaryDependencyLinksAreSafe(directory) {
  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    const path = join(directory, entry.name);

    if (entry.isSymbolicLink()) {
      let target;
      try {
        target = await realpath(path);
      } catch (error) {
        throw new Error(`Copied dependency link is broken: ${path}`, { cause: error });
      }

      const outsideCopy = relative(temporaryRootCanonical, target);
      if (
        outsideCopy !== "" &&
        (outsideCopy === ".." || outsideCopy.startsWith(`..${sep}`) || outsideCopy.startsWith(sep))
      ) {
        throw new Error(`Copied dependency link escapes disposable copy: ${path} -> ${target}`);
      }
      continue;
    }

    if (entry.isDirectory()) {
      await assertTemporaryDependencyLinksAreSafe(path);
    }
  }
}

async function removeTemporaryCopy() {
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function copyRepository() {
  await assertNoRepositorySymlinks(repository);

  await cp(repository, temporaryRoot, {
    recursive: true,
    filter: isIncluded,
    // The tree is checked above. Dereferencing here also makes a symlink
    // created concurrently with the check harmless to the disposable copy.
    dereference: true,
  });

  // Reuse installed third-party dependencies, but copy the tree itself so
  // Stryker/Vitest writes cannot reach the real checkout. npm's workspace
  // links are rebuilt after the copy to point at temporary package sources.
  await cp(join(repository, "node_modules"), join(temporaryRoot, "node_modules"), {
    recursive: true,
    // Preserve relative .bin links. They resolve to the copied dependency
    // packages; flattening them breaks scripts whose imports are relative to
    // their package rather than to node_modules/.bin.
    dereference: false,
    verbatimSymlinks: true,
  });
  await rebuildWorkspaceLinks();
  await assertTemporaryDependencyLinksAreSafe(join(temporaryRoot, "node_modules"));
}

function forwardSignal(signal) {
  receivedSignal ??= signal;

  if (child !== undefined && child.exitCode === null && child.pid !== undefined) {
    try {
      // detached makes the child the process-group leader. A negative pid
      // signals Stryker and every worker it spawned, not just the launcher.
      if (process.platform === "win32") {
        child.kill(signal);
      } else {
        process.kill(-child.pid, signal);
      }
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

process.once("SIGINT", () => forwardSignal("SIGINT"));
process.once("SIGTERM", () => forwardSignal("SIGTERM"));

try {
  await copyRepository();
  if (receivedSignal === undefined) {
    const stryker = join(temporaryRoot, "node_modules", ".bin", "stryker");
    const args = [stryker, "run", "stryker.config.ts", ...process.argv.slice(2)];

    child = spawn(process.execPath, args, {
      cwd: temporaryRoot,
      detached: true,
      env: { ...process.env, SANDBOXD_MUTATION_COPY: "1" },
      stdio: "inherit",
    });
    childStarted = true;

    exitCode = await new Promise((resolveExit) => {
      child.once("error", (error) => {
        console.error(`Unable to start Stryker in disposable copy: ${error.message}`);
        resolveExit(1);
      });
      child.once("exit", (code, signal) => {
        resolveExit(code ?? (signal === "SIGINT" ? 130 : 1));
      });
    });
  } else {
    exitCode = signalExitCode(receivedSignal);
  }
} catch (error) {
  console.error(`Unable to prepare disposable mutation copy: ${error.message}`);
  exitCode = receivedSignal === undefined ? 1 : signalExitCode(receivedSignal);
} finally {
  if (exitCode === 0) {
    await removeTemporaryCopy();
  } else if (!childStarted) {
    // A copy that never launched Stryker is not useful for debugging and may
    // be incomplete because termination arrived during preparation.
    await removeTemporaryCopy();
  } else {
    console.error(`Mutation run failed; disposable copy retained at ${temporaryRoot}`);
  }
}

process.exitCode = exitCode;
