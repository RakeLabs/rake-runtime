import path from "node:path";
import { RakeError } from "@rake/connector-sdk";

/**
 * Remote paths are POSIX paths regardless of the local platform. These helpers
 * operate on `path.posix` so Windows clients behave predictably when talking to
 * a Unix SFTP server.
 */

/** True when `target` is `root` or lives beneath it. */
export function isWithinRemoteRoot(root: string, target: string): boolean {
  const relative = path.posix.relative(root, target);
  return (
    relative === "" ||
    (!relative.startsWith("../") && relative !== ".." && !path.posix.isAbsolute(relative))
  );
}

/**
 * Resolves a caller-supplied path against the configured root and rejects
 * traversal. Absolute paths are accepted only when they already live inside the
 * root.
 */
export function resolveRemotePath(root: string, requested: string): string {
  if (requested.includes("\0")) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Path contains a null byte", {
      context: { requested },
    });
  }
  const target = path.posix.resolve(root, requested);
  if (!isWithinRemoteRoot(root, target)) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Resolved path escapes the configured root", {
      context: { root, requested },
    });
  }
  return target;
}

/** Converts an absolute remote path to a path relative to the root. */
export function toRemoteRelativePath(root: string, target: string): string {
  const relative = path.posix.relative(root, target);
  return relative === "" ? "." : relative;
}

/** True when a value is an absolute POSIX path without null bytes. */
export function isAbsoluteRemotePath(value: string): boolean {
  return !value.includes("\0") && path.posix.isAbsolute(value);
}
