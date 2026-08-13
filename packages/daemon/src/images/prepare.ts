import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { IMAGE_REPOSITORY_PATTERN, PINNED_IMAGE_PATTERN } from "./reference.js";

const BuildMetadataSchema = z.object({
  "containerimage.digest": z.string().regex(/^sha256:[0-9a-f]{64}$/u),
});

export type ImagePlatform = "linux/amd64" | "linux/arm64";

export interface PreparedRepositoryImage {
  readonly source: "dockerfile" | "configured-default";
  readonly image: string;
  readonly platform?: ImagePlatform;
}

export interface ImageBuildInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

export type ImageBuildRunner = (invocation: ImageBuildInvocation) => Promise<void>;

export interface PrepareRepositoryImageOptions {
  readonly repositoryRoot: string;
  readonly defaultImage: string;
  readonly imageRepository?: string;
  readonly platform?: ImagePlatform;
  readonly runner?: ImageBuildRunner;
}

function selectDockerfile(repositoryRoot: string): string | null {
  const sandboxDirectory = join(repositoryRoot, ".sandbox");
  try {
    const stat = lstatSync(sandboxDirectory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("repository .sandbox must be a regular directory, not a symlink");
    }
    const sandboxDockerfile = join(sandboxDirectory, "Dockerfile");
    try {
      const dockerfileStat = lstatSync(sandboxDockerfile);
      if (!dockerfileStat.isFile() || dockerfileStat.isSymbolicLink()) {
        throw new Error(".sandbox/Dockerfile must be a regular file, not a symlink");
      }
      return sandboxDockerfile;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  const rootDockerfile = join(repositoryRoot, "Dockerfile");
  try {
    const dockerfileStat = lstatSync(rootDockerfile);
    if (!dockerfileStat.isFile() || dockerfileStat.isSymbolicLink()) {
      throw new Error("root Dockerfile must be a regular file, not a symlink");
    }
    return rootDockerfile;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function hostPlatform(): ImagePlatform {
  if (process.arch === "x64") return "linux/amd64";
  if (process.arch === "arm64") return "linux/arm64";
  throw new Error(`unsupported host architecture for image preparation: ${process.arch}`);
}

export const runImageBuild: ImageBuildRunner = async ({ command, args, cwd }) => {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (${signal ?? `exit ${String(code)}`})`));
    });
  });
};

/**
 * Detect and prepare the trusted repository Dockerfile, preferring
 * `.sandbox/Dockerfile` over the root `Dockerfile`. The long-running daemon
 * never receives the Docker socket: this explicit operator action pushes a
 * build and returns the immutable reference that daemon config uses.
 */
export async function prepareRepositoryImage(
  options: PrepareRepositoryImageOptions,
): Promise<PreparedRepositoryImage> {
  if (!PINNED_IMAGE_PATTERN.test(options.defaultImage)) {
    throw new Error("default image must be digest-pinned (name@sha256:<64 lowercase hex>)");
  }

  const repositoryRoot = realpathSync(options.repositoryRoot);
  if (!lstatSync(repositoryRoot).isDirectory()) {
    throw new Error("repository root must be a directory");
  }

  const reservedPath = join(repositoryRoot, ".sandboxd");
  try {
    lstatSync(reservedPath);
    throw new Error("repository root contains reserved .sandboxd path");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      // Expected: `.sandboxd` is reserved daemon workspace metadata.
    } else {
      throw error;
    }
  }

  const dockerfile = selectDockerfile(repositoryRoot);
  if (dockerfile === null) return { source: "configured-default", image: options.defaultImage };

  const imageRepository = options.imageRepository;
  if (imageRepository === undefined || !IMAGE_REPOSITORY_PATTERN.test(imageRepository)) {
    throw new Error(
      "Dockerfile preparation requires a lowercase --image-repository without a tag or digest",
    );
  }

  const platform = options.platform ?? hostPlatform();
  if (platform !== "linux/amd64" && platform !== "linux/arm64") {
    throw new Error(`unsupported image platform: ${String(platform)}`);
  }

  const temporaryRoot = mkdtempSync(join(tmpdir(), "sandboxd-image-"));
  const metadataFile = join(temporaryRoot, "metadata.json");
  const transportTag = `${imageRepository}:sandboxd-build-${process.pid}-${Date.now().toString(36)}`;
  try {
    await (options.runner ?? runImageBuild)({
      command: "docker",
      cwd: repositoryRoot,
      args: [
        "buildx",
        "build",
        "--file",
        dockerfile,
        "--platform",
        platform,
        "--tag",
        transportTag,
        "--push",
        "--provenance=false",
        "--sbom=false",
        "--metadata-file",
        metadataFile,
        repositoryRoot,
      ],
    });

    const metadata = BuildMetadataSchema.safeParse(JSON.parse(readFileSync(metadataFile, "utf8")));
    if (!metadata.success) {
      throw new Error("Docker build did not return a valid containerimage.digest");
    }
    return {
      source: "dockerfile",
      image: `${imageRepository}@${metadata.data["containerimage.digest"]}`,
      platform,
    };
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}
