import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runAdmin } from "../src/admin.js";
import {
  prepareRepositoryImage,
  type ImageBuildInvocation,
} from "../src/images/prepare.js";

const DEFAULT_IMAGE = `docker.io/library/node@sha256:${"a".repeat(64)}`;
const BUILT_DIGEST = `sha256:${"b".repeat(64)}`;

let roots: string[] = [];

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "sandboxd-repository-"));
  roots.push(root);
  return root;
}

describe("trusted repository image preparation", () => {
  it("uses the configured pinned image when no supported Dockerfile exists", async () => {
    const root = repository();
    const result = await prepareRepositoryImage({
      repositoryRoot: root,
      defaultImage: DEFAULT_IMAGE,
      runner: async () => {
        throw new Error("builder must not run");
      },
    });

    expect(result).toEqual({ source: "configured-default", image: DEFAULT_IMAGE });
  });

  it("builds and pushes a root Dockerfile, then returns its immutable digest", async () => {
    const root = repository();
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\n", { mode: 0o600 });
    const canonicalRoot = realpathSync(root);
    let invocation: ImageBuildInvocation | undefined;

    const result = await prepareRepositoryImage({
      repositoryRoot: root,
      defaultImage: DEFAULT_IMAGE,
      imageRepository: "registry.example.test/personal/sandboxd",
      platform: "linux/amd64",
      runner: async (received) => {
        invocation = received;
        const metadataIndex = received.args.indexOf("--metadata-file");
        expect(metadataIndex).toBeGreaterThan(-1);
        writeFileSync(
          received.args[metadataIndex + 1]!,
          JSON.stringify({ "containerimage.digest": BUILT_DIGEST }),
        );
      },
    });

    expect(result).toEqual({
      source: "dockerfile",
      image: `registry.example.test/personal/sandboxd@${BUILT_DIGEST}`,
      platform: "linux/amd64",
    });
    expect(invocation).toMatchObject({ command: "docker", cwd: canonicalRoot });
    expect(invocation?.args).toEqual(
      expect.arrayContaining([
        "buildx",
        "build",
        "--file",
        join(canonicalRoot, "Dockerfile"),
        "--platform",
        "linux/amd64",
        "--push",
        "--provenance=false",
        "--sbom=false",
      ]),
    );
  });

  it("prefers .sandbox/Dockerfile while keeping the repository root as build context", async () => {
    const root = repository();
    mkdirSync(join(root, ".sandbox"));
    writeFileSync(join(root, ".sandbox", "Dockerfile"), "FROM sandbox\n");
    writeFileSync(join(root, "Dockerfile"), "FROM root\n");
    const canonicalRoot = realpathSync(root);
    let invocation: ImageBuildInvocation | undefined;

    await prepareRepositoryImage({
      repositoryRoot: root,
      defaultImage: DEFAULT_IMAGE,
      imageRepository: "registry.example.test/personal/sandboxd",
      runner: async (received) => {
        invocation = received;
        const metadataIndex = received.args.indexOf("--metadata-file");
        writeFileSync(
          received.args[metadataIndex + 1]!,
          JSON.stringify({ "containerimage.digest": BUILT_DIGEST }),
        );
      },
    });

    expect(invocation?.cwd).toBe(canonicalRoot);
    expect(invocation?.args).toEqual(
      expect.arrayContaining([
        "--file",
        join(canonicalRoot, ".sandbox", "Dockerfile"),
      ]),
    );
    expect(invocation?.args.at(-1)).toBe(canonicalRoot);
  });

  it("uses the root Dockerfile when .sandbox exists without one", async () => {
    const root = repository();
    mkdirSync(join(root, ".sandbox"));
    writeFileSync(join(root, "Dockerfile"), "FROM root\n");
    let invocation: ImageBuildInvocation | undefined;

    await prepareRepositoryImage({
      repositoryRoot: root,
      defaultImage: DEFAULT_IMAGE,
      imageRepository: "registry.example.test/personal/sandboxd",
      runner: async (received) => {
        invocation = received;
        const metadataIndex = received.args.indexOf("--metadata-file");
        writeFileSync(
          received.args[metadataIndex + 1]!,
          JSON.stringify({ "containerimage.digest": BUILT_DIGEST }),
        );
      },
    });

    expect(invocation?.args).toEqual(
      expect.arrayContaining(["--file", join(realpathSync(root), "Dockerfile")]),
    );
  });

  it("rejects reserved metadata and non-regular Dockerfiles", async () => {
    const reserved = repository();
    mkdirSync(join(reserved, ".sandboxd"));
    await expect(
      prepareRepositoryImage({ repositoryRoot: reserved, defaultImage: DEFAULT_IMAGE }),
    ).rejects.toThrow("reserved .sandboxd");

    const directoryDockerfile = repository();
    mkdirSync(join(directoryDockerfile, "Dockerfile"));
    await expect(
      prepareRepositoryImage({ repositoryRoot: directoryDockerfile, defaultImage: DEFAULT_IMAGE }),
    ).rejects.toThrow("regular file");

    const symlinkedRootDockerfile = repository();
    writeFileSync(join(symlinkedRootDockerfile, "source"), "FROM scratch\n");
    symlinkSync("source", join(symlinkedRootDockerfile, "Dockerfile"));
    await expect(
      prepareRepositoryImage({
        repositoryRoot: symlinkedRootDockerfile,
        defaultImage: DEFAULT_IMAGE,
      }),
    ).rejects.toThrow("root Dockerfile must be a regular file");

    const sandboxDockerfile = repository();
    mkdirSync(join(sandboxDockerfile, ".sandbox", "Dockerfile"), { recursive: true });
    await expect(
      prepareRepositoryImage({ repositoryRoot: sandboxDockerfile, defaultImage: DEFAULT_IMAGE }),
    ).rejects.toThrow(".sandbox/Dockerfile must be a regular file");

    const symlinkedSandbox = repository();
    const externalSandbox = repository();
    symlinkSync(externalSandbox, join(symlinkedSandbox, ".sandbox"));
    await expect(
      prepareRepositoryImage({ repositoryRoot: symlinkedSandbox, defaultImage: DEFAULT_IMAGE }),
    ).rejects.toThrow("repository .sandbox must be a regular directory");

    const symlinkedSandboxDockerfile = repository();
    mkdirSync(join(symlinkedSandboxDockerfile, ".sandbox"));
    writeFileSync(join(symlinkedSandboxDockerfile, "source"), "FROM scratch\n");
    symlinkSync("../source", join(symlinkedSandboxDockerfile, ".sandbox", "Dockerfile"));
    await expect(
      prepareRepositoryImage({
        repositoryRoot: symlinkedSandboxDockerfile,
        defaultImage: DEFAULT_IMAGE,
      }),
    ).rejects.toThrow(".sandbox/Dockerfile must be a regular file");
  });

  it("requires a push repository and validates Docker's manifest digest", async () => {
    const root = repository();
    writeFileSync(join(root, "Dockerfile"), "FROM scratch\n");

    await expect(
      prepareRepositoryImage({ repositoryRoot: root, defaultImage: DEFAULT_IMAGE }),
    ).rejects.toThrow("--image-repository");

    await expect(
      prepareRepositoryImage({
        repositoryRoot: root,
        defaultImage: DEFAULT_IMAGE,
        imageRepository: "registry.example.test/personal/sandboxd:latest",
      }),
    ).rejects.toThrow("without a tag or digest");

    await expect(
      prepareRepositoryImage({
        repositoryRoot: root,
        defaultImage: DEFAULT_IMAGE,
        imageRepository: "registry.example.test/personal/sandboxd",
        runner: async (received) => {
          const metadataIndex = received.args.indexOf("--metadata-file");
          writeFileSync(received.args[metadataIndex + 1]!, JSON.stringify({}));
        },
      }),
    ).rejects.toThrow("containerimage.digest");
  });

  it("exposes preparation through sandboxd-admin without broadening the RPC", async () => {
    const root = repository();
    const prepared = {
      source: "dockerfile" as const,
      image: `registry.example.test/personal/sandboxd@${BUILT_DIGEST}`,
      platform: "linux/arm64" as const,
    };
    const result = await runAdmin(
      [
        "prepare-image",
        "--repository",
        root,
        "--default-image",
        DEFAULT_IMAGE,
        "--image-repository",
        "registry.example.test/personal/sandboxd",
        "--platform",
        "linux/arm64",
      ],
      {
        prepareImage: async (options) => {
          expect(options).toEqual({
            repositoryRoot: root,
            defaultImage: DEFAULT_IMAGE,
            imageRepository: "registry.example.test/personal/sandboxd",
            platform: "linux/arm64",
          });
          return prepared;
        },
      },
    );

    expect(result).toEqual({ ok: true, output: prepared });
  });
});
