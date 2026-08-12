/** Immutable OCI image references accepted by the daemon and image preparer. */
export const PINNED_IMAGE_PATTERN = /^[^\s@]+@sha256:[0-9a-f]{64}$/u;

/**
 * A registry repository without a tag or digest. Deliberately conservative:
 * Docker/OCI repositories are lowercase, and the optional first component may
 * carry a registry port.
 */
export const IMAGE_REPOSITORY_PATTERN =
  /^(?:[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/u;
