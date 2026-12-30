import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Packaging invariants for every workspace package.
 *
 * These checks are intentionally static and fast. They catch the mistakes that
 * make `pnpm pack` produce an unusable artifact (missing `exports`, source-only
 * files, a bin without a shebang, or an accidental registry/unpinned internal
 * dependency) without requiring a build, network, or publish.
 */

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const packagesRoot = path.join(repositoryRoot, "packages");

interface ExportEntry {
  readonly types?: string;
  readonly import?: string;
}

interface PackageManifest {
  readonly name?: string;
  readonly version?: string;
  readonly private?: boolean;
  readonly description?: string;
  readonly repository?: {
    readonly type?: string;
    readonly url?: string;
    readonly directory?: string;
  };
  readonly homepage?: string;
  readonly bugs?: { readonly url?: string };
  readonly license?: string;
  readonly type?: string;
  readonly files?: readonly string[];
  readonly main?: string;
  readonly types?: string;
  readonly exports?: Readonly<Record<string, ExportEntry>>;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly bin?: Readonly<Record<string, string>>;
}

interface WorkspacePackage {
  readonly directory: string;
  readonly manifest: PackageManifest;
}

async function readWorkspacePackages(): Promise<WorkspacePackage[]> {
  const entries = await readdir(packagesRoot, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  return Promise.all(
    directories.map(async (directory) => {
      const text = await readFile(path.join(packagesRoot, directory, "package.json"), "utf8");
      return { directory, manifest: JSON.parse(text) as PackageManifest };
    }),
  );
}

const packages = await readWorkspacePackages();

describe("workspace package manifests", () => {
  it("discover every package", () => {
    expect(packages.map((entry) => entry.directory)).toEqual([
      "cli",
      "connector-filesystem",
      "connector-postgres",
      "connector-rest",
      "connector-sdk",
      "connector-sftp",
      "core",
      "execution",
      "flow",
      "query",
      "query-duckdb",
    ]);
  });

  it("declare stable publish metadata and a single ESM entrypoint", () => {
    for (const { directory, manifest } of packages) {
      const expectedName = directory === "core" ? "rake-runtime" : `rake-${directory}`;
      expect(manifest.name, directory).toBe(expectedName);
      expect(manifest.version, directory).toMatch(/^\d+\.\d+\.\d+$/);
      expect(manifest.private, directory).toBeUndefined();
      expect(manifest.description, directory).toBeTypeOf("string");
      expect(manifest.repository, directory).toEqual({
        type: "git",
        url: "git+https://github.com/RakeLabs/rake-runtime.git",
        directory: `packages/${directory}`,
      });
      expect(manifest.homepage, directory).toBe("https://github.com/RakeLabs/rake-runtime#readme");
      expect(manifest.bugs, directory).toEqual({
        url: "https://github.com/RakeLabs/rake-runtime/issues",
      });
      expect(manifest.license, directory).toBe("Apache-2.0");
      expect(manifest.type, directory).toBe("module");
      expect(manifest.scripts?.build, directory).toBeTypeOf("string");
      expect(manifest.main, directory).toBe("./dist/index.js");
      expect(manifest.types, directory).toBe("./dist/index.d.ts");
      expect(manifest.exports?.["."], directory).toEqual({
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
      });
    }
  });

  it("pack only built output and allow the CLI bin", () => {
    for (const { directory, manifest } of packages) {
      const files = manifest.files ?? [];
      expect(files, directory).toContain("dist");
      for (const entry of files) {
        expect(["dist", "bin"], `${directory}: ${entry}`).toContain(entry);
      }
      if (directory === "cli") {
        expect(files).toContain("bin");
      } else {
        expect(files).not.toContain("bin");
      }
    }
  });

  it("point the CLI bin at an executable shebang script", async () => {
    const cli = packages.find((entry) => entry.directory === "cli");
    expect(cli?.manifest.bin).toEqual({ rake: "./bin/rake.mjs" });

    const text = await readFile(path.join(packagesRoot, "cli", "bin", "rake.mjs"), "utf8");
    expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(text).toContain("runCli");
  });

  it("keep internal dependencies inside the workspace", () => {
    const names = new Set(packages.map((entry) => entry.manifest.name));
    for (const { directory, manifest } of packages) {
      for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
        if (!dependency.startsWith("rake-")) {
          continue;
        }
        expect(names.has(dependency), `${directory} -> ${dependency}`).toBe(true);
        expect(range, `${directory} -> ${dependency}`).toBe("workspace:*");
      }
    }
  });
});
