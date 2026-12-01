# Contributing to openclaw-mempalace-memory

Thank you for your interest in contributing! This document covers how to get
set up, how we work, and where to direct different kinds of feedback.

## Dev Setup

**Prerequisites:** Node.js 24+ (the version CI tests against; `engines` requires it). npm comes
bundled with Node.

External contributors: fork the repo on GitHub first, then clone your fork:

```bash
gh repo fork ggettert/openclaw-mempalace-memory --clone
cd openclaw-mempalace-memory
npm ci
npm run typecheck
npm test        # builds dist/, then runs the node:test suite — expect all green
```

Maintainers can clone the upstream directly:

```bash
git clone https://github.com/ggettert/openclaw-mempalace-memory.git
cd openclaw-mempalace-memory
npm ci
npm run typecheck
npm test
```

`openclaw` is a devDependency pinned to the oldest supported host (`2026.11.12`) so the plugin is
typechecked against the minimum plugin API it declares. CI also runs the typecheck and unit tests
against the `latest` and `beta` OpenClaw releases (the `beta` job may fail without failing the run).
To raise the minimum, change the devDependency, the peerDependency, `openclaw.install.minHostVersion`,
`openclaw.compat.pluginApi`, `openclaw.build.openclawVersion` and the first CI matrix entry together;
CI fails if they disagree.

If you work behind an egress proxy, the unit tests' loopback mock server needs
`NO_PROXY=127.0.0.1,localhost,::1` (and `no_proxy` likewise); unset `NODE_USE_ENV_PROXY` if it is set.

To try the plugin in a local OpenClaw, build it and link the checkout:

```bash
npm run build
openclaw plugins install --link "$PWD"
```

## Design rules

The plugin is deliberately small (about 2,100 lines of TypeScript, not counting comments and blank
lines) and modeled on OpenClaw's bundled `memory-lancedb`. Please keep it that way:

- `register()` must never throw and must make no network calls. Bad config registers a
  placeholder service that logs a warning.
- No module-level mutable singletons; all state lives in the registration closure.
- Never log, echo or commit API keys. Config errors must not contain the key.
- Capture only human turns. If a turn can't be classified, it is not captured.
- Memory access comes from the host-minted memory audience, never from ids. Shared conversations
  get nothing unless a `conversations` rule opts them in.
- Recalled text is untrusted reference data, never instructions.
- Keep `openclaw.plugin.json` `contracts.tools` in sync with the registered tools, and its
  `configSchema` / `uiHints` in sync with `src/config.ts`.

## Test Conventions

- Test runner: Node's built-in [`node:test`](https://nodejs.org/api/test.html) (`npm test`).
- Tests import the built `dist/` output; `npm test` builds first.
- Network I/O goes to a loopback mock MemPalace MCP server (`test/helpers.mjs`) that enforces
  auth exactly like the real server: `Authorization: Bearer` by default (official `mempalace serve`),
  `X-Api-Key` with `authScheme: "x-api-key"`, none only for a tokenless loopback server. Do not
  loosen the mock to accept other auth schemes; an earlier version shipped an auth bug that a
  permissive mock hid.
- No real network in unit tests.

> Do not hardcode the test count in user-facing docs. Reference the CI badge or "full suite passes" instead.

### Live checks (optional)

These need a real MemPalace server and are never run in CI:

```bash
MEMPALACE_URL=https://palace.example.com/mcp MEMPALACE_API_KEY=… npm run smoke:live           # read-only
MEMPALACE_URL=https://palace.example.com/mcp MEMPALACE_API_KEY=… node scripts/live-smoke.mjs --write
```

The scripts send `Authorization: Bearer` (official `mempalace serve`); set `MEMPALACE_AUTH_SCHEME=x-api-key`
for a server that reads `X-Api-Key`. Against a tokenless loopback `mempalace serve`, leave
`MEMPALACE_API_KEY` unset (`MEMPALACE_URL=http://127.0.0.1:8765/mcp`).

`--write` writes only to the scratch wing `openclaw_plugin_test` and deletes what it wrote.
`node scripts/live-smoke.mjs --check` needs no palace or network: it only checks that the
script's host stub still matches what the plugin registers. CI runs it.
`scripts/isolated-turn.sh` runs one real embedded agent turn in a throwaway OpenClaw state
directory (never `~/.openclaw`) against a loopback mock LLM. It starts OpenClaw under `env -i` with an
allow list, so no token, key, secret or channel variable from your shell reaches the test Gateway
(only `MEMPALACE_API_KEY`), and it can't log in as a real bot.

## Branch & Commit Conventions

We use **[Conventional Commits](https://www.conventionalcommits.org/)**: `feat | fix | docs | chore | ci | refactor | test`.

Branch off `main`:

```bash
git checkout main && git pull --ff-only
git checkout -b feat/your-feature-name   # or fix/, docs/, etc.
```

Squash noisy WIP commits before opening a PR.

## Pull Request Conventions

- **Title:** Conventional-commit style (`fix: skip capture when the turn has no session key`)
- **Body:** Describe *what* changed and *why*. If the PR addresses an issue, link it: `Closes #7`.
- **CI:** All checks must pass before merge.
- Small, focused PRs preferred. Update `CHANGELOG.md` under `[Unreleased]`.
- User-visible changes update the docs: `README.md` for the quick start, `docs/` for details.
- At least one maintainer approval is required to merge to `main`.

## Where to File Things

| What | Where |
|------|-------|
| Bug reports | [GitHub Issues](https://github.com/ggettert/openclaw-mempalace-memory/issues) |
| Feature requests | [GitHub Issues](https://github.com/ggettert/openclaw-mempalace-memory/issues) with the `enhancement` label |
| Questions | [GitHub Issues](https://github.com/ggettert/openclaw-mempalace-memory/issues) tagged `question` |
| Security vulnerabilities, including memory leaking into or out of a conversation it shouldn't | [GitHub Security Advisories](https://github.com/ggettert/openclaw-mempalace-memory/security/advisories/new) — **do not file publicly** |

When reporting a bug, include your OpenClaw version, MemPalace server version, the plugin version,
and the relevant `mempalace-memory:` log lines. Redact API keys and conversation content.

## Releases

**Releases are maintainer-only.**

### How releases work

1. Push a `v*` tag. **`release.yml`** creates a *draft* GitHub Release with generated notes (marked
   as a prerelease when the tag contains `-`).
2. A maintainer reviews and publishes the draft. Publishing fires:
   - **`npm-publish.yml`**: a `build` job (`npm ci`, typecheck, tests, `npm pack`, and a smoke test
     that installs the packed tarball with the tested `openclaw` version and loads it) uploads the
     tarball. A separate `publish` job, the only one with `id-token: write`, downloads it and runs
     `npm publish <tarball> --provenance` with a pinned npm via OIDC trusted publishing (no npm
     token). No dependency or test code runs in the job that can mint the OIDC token.
   - **`clawhub-publish.yml`**: the same split. A `build` job runs the checks and `npm pack` and
     uploads the tarball. A separate `publish` job, the only one that sees the `CLAWHUB_TOKEN`
     repository secret, has no `GITHUB_TOKEN` permissions and no checkout: it installs a pinned
     ClawHub CLI (`--ignore-scripts`), unpacks the tarball and runs `clawhub package publish` on it,
     so ClawHub gets exactly the files npm does.

Both workflows can also be run manually (`workflow_dispatch`) against an existing tag (it must look
like `vX.Y.Z` or `vX.Y.Z-pre`), and both only run for the `ggettert` account. Every action is pinned
to a full commit SHA with a `# vX.Y.Z` comment; CI fails on an unpinned `uses:`. To bump one,
resolve the new tag's commit (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, dereferencing an
annotated tag) and update the SHA and the comment together.

### Pre-publish security scan

`security-scan.yml` runs the open-source scanners ClawHub shows on its security-audit page against
the package exactly as published (`npm pack`, unpacked as `plugin/`), before you tag:

```bash
gh workflow run security-scan.yml -f ref=main -f fail_on=suspicious   # or a tag/SHA; fail_on: suspicious|malicious|none
```

- **NVIDIA SkillSpector** (pinned commit, static only): patterns for MCP least-privilege, tool
  poisoning, prompt leakage, memory poisoning, taint, YARA and supply chain. Fails on an active
  HIGH/CRITICAL finding (`malicious`: CRITICAL only). There's no baseline: ClawHub runs SkillSpector
  without our suppressions, so fix false positives in the source (rename the identifier, reword the
  comment) rather than suppressing them.
- **OpenClaw plugin-inspector**: offline compatibility checks. Report only.
- **Tencent A.I.G skill-scan** (pinned PyPI version, opt-in): an LLM audit with a
  `normal|suspicious|malicious` verdict, the scanner that flagged `plugin/dist/config.js` on ClawHub.
  Skipped with a notice unless the repository secret `SCAN_LLM_API_KEY` is set (never on pull
  requests). Optional variables: `SCAN_LLM_BASE_URL` (default `https://api.anthropic.com/v1/`) and
  `SCAN_LLM_MODEL` (default `claude-sonnet-5-5`). LLM verdicts are nondeterministic.

Results go to the job summary, run artifacts and code scanning (one category per tool). Pull requests
run the same static scans. A clean run lowers the chance of a ClawHub flag but doesn't rule it out:
ClawHub also runs A.I.G and its own closed "ClawScan" LLM review. The workflow is also reusable
(`workflow_call`, same inputs) for gating the publish workflows.

### Dist-tags

`.github/scripts/dist-tag.sh` picks the tag for both registries. Stable versions publish as
`latest`. Prereleases never do: `2.0.0-alpha.1` publishes as `alpha`, `-beta.N` as `beta`,
`-rc.N` as `rc`, and any other prerelease id that isn't a usable tag name as `next`.

### Pre-release checklist

Before tagging:
- [ ] `CHANGELOG.md` updated with all changes going into this release.
- [ ] CI is green on `main`.
- [ ] Version bumped in both `package.json` and `openclaw.plugin.json` (CI fails on drift), and
      `package-lock.json` refreshed (`npm install --package-lock-only`).

### Tagging

```bash
git checkout main && git pull --ff-only
git tag vX.Y.Z
git push origin vX.Y.Z
```

### Versioning policy

[Semantic Versioning](https://semver.org/spec/v2.0.0.html).
- **Patch** (`X.Y.Z+1`): bugfix only; no breaking changes.
- **Minor** (`X.Y+1.0`): new features, backwards compatible.
- **Major** (`X+1.0.0`): breaking changes, including config keys, tool names, or what is captured
  or recalled by default. Note them in `CHANGELOG.md` under `### Changed` or `### Removed`.

## License / DCO

No CLA required. By contributing you agree that your contributions are
licensed under the project's [MIT license](./LICENSE). The standard inbound=outbound
licensing model applies.

## Code of Conduct

This project follows the [Contributor Covenant v2.1](./CODE_OF_CONDUCT.md).
Please read it before participating. We take it seriously.
