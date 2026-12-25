# Publishing

Nothing in this repository is published to a registry. All packages are marked
`"private": true` and no release workflow exists. Publishing requires explicit
owner approval and a manual run; it must never be triggered automatically by a
push, tag, or pull request.

This document describes the intended process so that it can be reviewed before
any package is made public. It is not an authorization to publish.

## Preconditions

Before the first publish:

1. Remove `"private": true` from the packages being published and set accurate
   `version`, `repository`, `homepage`, `bugs`, and `license` fields.
2. Confirm the public package names and scope are available and owned by the
   project.
3. Replace `workspace:*` dependency ranges with concrete versions in published
   manifests (pnpm rewrites these during `pnpm publish`, but the result must be
   reviewed).
4. Ensure every package has a build that produces `dist` from `src`, and that
   `files` contains only `dist` (and `bin` for the CLI).
5. Verify the license text and third-party notices, including native or optional
   dependencies such as DuckDB and ssh2.
6. Add the packages to the status documentation with their real support level.

## Required checks

Run from a clean checkout:

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test:integration
pnpm build
```

Also pack each candidate package and inspect the tarball:

```bash
pnpm --filter @rake/core pack --dry-run
```

Confirm that no test fixtures, secrets, source maps pointing at absolute paths, or
unintended files are included.

For a local packed-consumer check with pnpm 12, install the tarballs through
local `file:` overrides in a clean directory and declare `allowBuilds` for
`cpu-features` and `ssh2` (both `false`; Rake uses ssh2's pure-JavaScript
fallback) in the consumer's `pnpm-workspace.yaml`. pnpm 12 treats unapproved
dependency build scripts as an install error, and because all packages are
private, transitive `@rake/*` dependencies need overrides as well.

## Manual release

1. Choose a semantic version per package and update changelogs.
2. Create a release branch and open a pull request. Review the packed file list
   for every package.
3. Obtain explicit approval from the maintainer who owns publishing rights.
4. Publish from a trusted machine with two-factor authentication, one package at
   a time, using provenance where the registry supports it.
5. Create a signed tag and release notes that match the published versions.
6. Verify installation from the registry in a clean directory, including the CLI
   bin and optional DuckDB adapter on each supported platform.

## Prohibited

- Publishing from CI on push, tag, or schedule.
- Publishing with long-lived registry tokens stored in the repository.
- Publishing packages that still contain synthetic-only or placeholder code while
  describing them as production-ready.
- Publishing `@rake/*` packages before the API version and changelog policy are
  settled.

## Current state

All workspace packages are private and unpublished. The CLI is available only
from this repository.
