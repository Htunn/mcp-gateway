# Releasing

Releases are produced by GitHub Actions when a version tag is pushed. No npm token is stored anywhere: npm publishing uses [Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC), and every version carries npm provenance, a CycloneDX SBOM and a container image with SLSA provenance.

```
git tag vX.Y.Z  ->  verify  ->  quality gates + image test  ->  build once  ->  npm publish  ->  GHCR image  ->  GitHub release
```

## One-time setup (maintainer)

1. **npm package and Trusted Publisher**
   * The package must exist before it can be bound (the `0.0.0-alpha.0` placeholder does this).
   * npmjs.com → package → **Settings** → **Trusted Publisher** → GitHub Actions:
     * Organization or user: `Htunn`
     * Repository: `mcp-gateway`
     * Workflow filename: `release.yml`
     * Environment name: `npm-release`
   * **Publishing access** → *Require two-factor authentication and disallow tokens*.
2. **GitHub environment `npm-release`** (Settings → Environments): add required reviewers, and restrict deployment to tags matching `v*`. The npm publish job waits for approval here.
3. **Branch protection on `main`** (Settings → Branches): require the `CI` checks (Test, Container image, CodeQL, Workflow lint) and pull requests.
4. **Private vulnerability reporting** (Settings → Code security): enabled; `SECURITY.md` points to it.
5. **Container package visibility**: after the first image push, open the package `mcp-gateway` under your profile → Packages → Package settings → change visibility to **Public**, and link it to the repository.

## Cutting a release

1. Start from an up-to-date `main` whose CI is green.
2. Update `CHANGELOG.md`: move the items from `[Unreleased]` into a new `## [X.Y.Z] - YYYY-MM-DD` section. The release fails if this section is missing or empty; its text becomes the GitHub release notes.
3. Bump the version without tagging: `npm version X.Y.Z --no-git-tag-version`, then commit (`chore(release): vX.Y.Z`) and merge to `main`.
4. **Rehearse** (optional but recommended): Actions → *Release* → *Run workflow* on `main`. It runs every check, builds the tarball, SBOM and image, and runs `npm publish --dry-run`. Nothing is published.
5. **Release**: `git tag vX.Y.Z && git push origin vX.Y.Z`. Approve the `npm-release` deployment when prompted.

Tag rules (enforced by `scripts/check-release.mjs` before anything is published): the tag is plain SemVer, equals the `package.json` version, points at a commit on `main`, and has a non-empty changelog section.

| Tag | npm dist-tag | Image tags | GitHub release |
|-----|--------------|------------|----------------|
| `v1.2.3` | `latest` | `1.2.3`, `1.2`, `latest` | release |
| `v1.3.0-rc.1` | `next` | `1.3.0-rc.1` | pre-release |

## What the pipeline guarantees

* The tarball that is published is the exact file that passed lint, typecheck, tests, coverage, `publint`, `are-the-types-wrong`, the dependency audit and a clean-room install (checksums are verified before publishing).
* Only the `publish-npm` job can mint the npm OIDC token, and it executes no repository code.
* Actions are pinned by commit SHA; `NPM_TOKEN` and `pull_request_target` are rejected by a CI check.

## Verifying a release (adopters)

```sh
npm view @htunn/mcp-gateway dist.attestations            # provenance is present
npm audit signatures                                      # in a project that installed it
gh release download vX.Y.Z -R Htunn/mcp-gateway -p SHA256SUMS -p '*.cdx.json'
docker buildx imagetools inspect ghcr.io/htunn/mcp-gateway:X.Y.Z   # shows provenance and SBOM attestations
```

## If a step fails

* **Before `publish-npm`**: nothing was published. Fix forward, delete the tag (`git push origin :refs/tags/vX.Y.Z`; `git tag -d vX.Y.Z`) and tag again.
* **`publish-npm` succeeded but `publish-image` or `github-release` failed**: re-run only the failed job from the Actions UI. Do not re-tag; the npm version cannot be republished.
* **`E404 ... PUT https://registry.npmjs.org/@htunn%2fmcp-gateway` right after "Signed provenance statement"**: the build, signing and packaging worked, but npm did not accept the OIDC token for this package, so nothing was published. The Trusted Publisher is missing or does not match exactly: owner `Htunn`, repository `mcp-gateway`, workflow filename `release.yml`, environment `npm-release` (case-sensitive). Fix the npm setting, then re-run only the failed jobs of the same tag run (Actions → the run → *Re-run failed jobs*, or `gh run rerun <run-id> --failed`). The tarball is reused from the run's artifacts (kept 30 days), so you do not need to re-tag. Other 401/403 errors have the same cause or an npm account that is not an owner of the package.

## Rolling back a bad release

Published npm versions are immutable. Contain first, then fix forward.

```sh
# 1. Warn users on the bad version (needs 2FA)
npm deprecate @htunn/mcp-gateway@X.Y.Z "Broken: <reason>. Use X.Y.W."

# 2. Point the default tag back at the last good version
npm dist-tag add @htunn/mcp-gateway@X.Y.W latest

# 3. Container image: re-point the tags at the previous good digest
docker buildx imagetools create -t ghcr.io/htunn/mcp-gateway:latest ghcr.io/htunn/mcp-gateway:X.Y.W

# 4. Revert the commit on main and release a patch
git revert <sha> && git push
```

`npm unpublish` is only for leaked secrets and only inside the registry's allowed window. Never force-push or move a release tag.

## Platform support

CI runs on Linux (Node 22, 24) and macOS (Node 22). The CLI adapter kills child process groups with POSIX signals, so it is not supported on Windows; use the HTTP adapter or run the sidecar container.
