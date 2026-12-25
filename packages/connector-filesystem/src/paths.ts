import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { RakeError } from "@rake/connector-sdk";

/** True when `target` is `root` or lives beneath it. */
export function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

/**
 * Resolves a caller-supplied path against the root and rejects traversal.
 * Accepts absolute paths only when they already live inside the root.
 */
export function resolveWithinRoot(root: string, requested: string): string {
  if (requested.includes("\0")) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Path contains a null byte", {
      context: { requested },
    });
  }
  const target = path.resolve(root, requested);
  if (!isWithin(root, target)) {
    throw new RakeError("RAKE_PATH_ESCAPE", "Resolved path escapes the configured root", {
      context: { root, requested },
    });
  }
  return target;
}

/**
 * Enforces the symlink policy for a resolved path.
 *
 * - `followSymlinks: false` rejects any symlink component in the path.
 * - `followSymlinks: true` permits symlinks only when the real target remains
 *   inside the root.
 *
 * Missing paths are left to the caller so they can report a precise error.
 */
export async function assertSymlinkPolicy(
  root: string,
  target: string,
  followSymlinks: boolean,
): Promise<void> {
  if (followSymlinks) {
    let real: string;
    try {
      real = await fs.realpath(target);
    } catch {
      return;
    }
    if (!isWithin(root, real)) {
      throw new RakeError("RAKE_SYMLINK_REJECTED", "Symlink resolves outside the configured root", {
        context: { requested: path.relative(root, target) },
      });
    }
    return;
  }

  const relative = path.relative(root, target);
  const segments = relative === "" ? [] : relative.split(path.sep);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stats: Stats;
    try {
      stats = await fs.lstat(current);
    } catch {
      return;
    }
    if (stats.isSymbolicLink()) {
      throw new RakeError(
        "RAKE_SYMLINK_REJECTED",
        "Symlinks are not followed unless followSymlinks is enabled",
        { context: { requested: path.relative(root, target) } },
      );
    }
  }
}

/** Converts an absolute path to a POSIX-style path relative to the root. */
export function toRelativePath(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (relative === "") {
    return ".";
  }
  return relative.split(path.sep).join("/");
}
