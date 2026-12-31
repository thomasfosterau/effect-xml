# Contributing

## Workflow

The main branch is `trunk`. Branch off `trunk`, open a pull request into `trunk`, and squash-merge with a conventional prefix (`feat:`, `fix:`, `docs:`, `chore:`, …).

- **Open a draft PR early**, so others can see the work is taken.
- **Rebase, don't merge.** Rebase onto `origin/trunk`; never merge `trunk` into your branch.
- **File issues** for bugs or improvements outside your change, rather than fixing them in passing or leaving a TODO. Keep issue bodies evergreen: edit the context, findings and chosen solution in place.
- **Dependabot** keeps dependencies current (see [Dependencies](#dependencies)).

## Toolchain

[Vite+](https://viteplus.dev) (`vp`) manages Node and pnpm; use it rather than calling them directly (`vp exec <bin>`, not `npx`). The pre-commit hook ([.vite-hooks/pre-commit](../.vite-hooks/pre-commit)) runs `vp staged` and then `vp run fallow:audit`.

| Command | What it does |
| --- | --- |
| `vp install` | Dependencies, git hooks, and the Effect-patched `tsc` / `oxlint` (`prepare`) |
| `vp check` | Format and type-aware lint |
| `vp run check` | The type gate: `src`, then tests, examples and `packages/cli` |
| `vp run test:unit` | Unit tests and the conformance gates |
| `vp run build` | `vp pack` → `dist/` |
| `vp run bundle:budgets` | Checks what each entry costs an app, and that it tree-shakes, against `bundle-budgets.json`; `-- --write` resets the budgets |
| `vp run size` | Bundle-size budgets |
| `vp run docgen` | Compiles and runs every JSDoc `@example`; writes `docs/api/` (ignored) |
| `vp run ci` | Everything CI runs, in order |
| `vp run bench` | Parsing benchmarks (not a gate) |
| `vp test run tests/xml.test.ts` | One test file |

[Fallow](https://docs.fallow.tools) checks module boundaries, dead code, complexity and duplication. Use it to polish your work (`vp run fallow`); its findings are guidance, not dogma. `vp run fallow:audit` (run by the pre-commit hook, after `vp run test:coverage`) fails only on findings the change introduces against `origin/trunk`. Before deleting "unused" code, trace it: `vp exec fallow dead-code --trace <file>:<export>`.

## Coding guidelines

- **Effect.** Use Effect (v4) idioms throughout, and prefer Effect's own modules (`Option`, `Array`, `Match`, `Schema`, …) to hand-rolled equivalents; convert existing code where practical. Exceptions: non-Effect APIs (adapt them at the edge) and hot paths where measurement shows plain code is needed (see [architecture.md](architecture.md#invariants)). Read the installed package rather than guessing an API: `node_modules/effect/` ships its typings, source and `ai-docs/`.
- **Public API.** Absence is `Option`; errors are `Schema.TaggedError`s under `SaxError`; validated names are branded (`TagName`, `AttrName`). Optional members are `?: T` (`exactOptionalPropertyTypes` is on). Import Effect modules as namespaces by path (`import * as Effect from "effect/Effect"`); relative imports carry `.ts`.
- **Exports** follow Effect's layout: `src/index.ts` re-exports each module as a PascalCase namespace (`export * as Sax from "./Sax.ts"`), and each is also importable from its PascalCase subpath (`./Sax`). A new module goes in `package.json` `exports`, the `pack` entries in `vite.config.ts` and `.fallowrc.json` `entry`.
- **Lints** are fixed in code. A rule is relaxed only in `vite.config.ts`, scoped and with its reason; every type assertion needs one too.
- **Tree shaking.** An app that uses one export must not ship the rest: `vp pack` writes one file per module (`unbundle`), so `export * as X` stays a namespace a bundler can take apart, and `scripts/pure-calls.ts` marks every call a module makes while loading as pure. So a call made for its effect is a statement of its own, never the value of a `const`.
- **Comments.** A file-level comment only for real context, under 50 words. Doc comments where they help a consumer's IntelliSense; every export keeps `@since` and `@category`, and the main entry points a runnable `@example` (docgen runs it, importing the package from `dist/`, so it must be complete and not throw). Inline comments only for what the code can't say. Don't reference issues, PRs or CI runs.
- **Tests** follow the shared [testing policy](https://github.com/thomasfosterau/create/blob/trunk/docs/testing.md): they check logic and behaviour against the specs. Don't test what the type system or a lint enforces. Effect programs run through `@effect/vitest` (`it.effect`, `layer`); `describe` / `expect` come from `vite-plus/test`. `tests/fuzz.test.ts` feeds the parsers seeded mutations of valid input and lists the seeds that fail: add a new parser to it, and run it for longer after changing one (`FUZZ_RUNS=20000`). A bug it finds gets a test of its own. The conformance baselines may only go up ([architecture.md](architecture.md#conformance-gates)).

## Before pushing

Run `vp run ci`, or the gates one at a time:

1. `vp check`
2. `vp run check`
3. `vp run test:unit`
4. `vp run build`
5. `vp run size` and `vp run bundle:budgets`
6. `vp run docgen`
7. `pnpm audit --audit-level high` (network)

A change to a hot path also reports `vp run bench` before and after. CI ([ci.yml](../.github/workflows/ci.yml)) runs `vp run ci` on Node `lts`, and `vp run ci:node` (the suites and build) on `latest`; the dev container builds only when its inputs change. Workflows pin each action to a full commit SHA with its version in a comment (`uses: actions/checkout@<sha> # v7.0.1`); Dependabot updates both. `uvx zizmor --offline .github` audits the workflows.

## Changesets

Every change to the published package's behaviour or its emitted `.d.ts` (doc comments included, as a `patch`) carries a changeset: `vp exec changeset`. README, guides, CI and tooling need none. Never version or publish by hand: the Release workflow opens a "chore: version packages" PR and publishes once the owner merges it ([PUBLISHING.md](PUBLISHING.md)).

All packages version together: `.changeset/config.json` puts every `@thomasfosterau/*` package in one `fixed` group, so each release gives them all the same version. A package marked `private` is left out until it is made public, then joins at the group's version.

## Dependencies

Dependabot ([dependabot.yml](../.github/dependabot.yml)) opens `@thomasfosterau/*` updates daily and every other update weekly, on Wednesday morning Melbourne time: the named runtime sets (`effect` and the like) each in one PR, and every other development dependency in the single `toolchain` group. Security updates skip the schedule and open as soon as an advisory lands, one PR each. Vite+ selects Node.js from `.node-version` and pnpm from `packageManager`; pnpm's own switching is off (`runtimeOnFail` / `pmOnFail`), so one version of each is installed and used. `packageManager` also pins pnpm with the SHA-512 of its `pnpm` npm tarball, and Vite+ fails on a mismatch. From pnpm 12 the executable is in the `@pnpm/exe.*` platform package, which the pin does not cover: Vite+ checks that against the registry's `dist.integrity`. After changing the version, print the new pin with `vp pm view pnpm@<v> dist.integrity | cut -d- -f2 | base64 -d | od -An -v -tx1 | tr -d ' \n'` and write it as `pnpm@<v>+sha512.<hex>`.

Every external version is in the `pnpm-workspace.yaml` catalog; `package.json` files use `catalog:`, `catalog:peers` or `workspace:^`. After editing the catalog, run `vp install` and commit `pnpm-lock.yaml`.

Dependabot groups the sets that must move together. It can't make the moves below: make them in a PR from a new branch started from its PR's head (never push to a `dependabot/*` branch, which stops it rebasing), and it closes its own PR once yours merges:

- **Toolchain** (`vite-plus`): run `vp dlx --package=vite-plus@<v> vp migrate --no-interactive` to re-pin `vite` and `vitest`, then drop the `minimumReleaseAgeExclude` entries it adds. Move the devcontainer image tag with it. `typescript` / `@typescript/native` move only with an `@effect/tsgo` that supports them (see the catalog comment).
- **Effect**: `effect`, `@effect/platform-node` and `@effect/vitest` share one version.
- **Peer ranges** (`catalogs.peers`) move only on purpose; raising the `effect` floor is breaking.
