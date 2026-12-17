# Contributing to vscode-r

If you are interested in writing code to fix issues, please see [Contributing](https://reditorsupport.github.io/vscode-R/contributing) on the documentation site.

## Debugging the extension

Use Node.js 22.13 or newer (CI uses Node.js 24) and the pnpm version declared in `package.json`. Install pnpm before running the repository commands:

```sh
npm install --global pnpm@11.27.1
pnpm --version
```

If a command reports `pnpm: command not found`, ensure pnpm's installation directory is on `PATH` and restart the terminal or VS Code. Use pnpm for repository commands; dependency installation and CI use the checked-in `pnpm-lock.yaml` and `pnpm-workspace.yaml` build-script policy.

1. Run `pnpm install --frozen-lockfile` and open this repository in VS Code.
2. Select **Launch Extension** in Run and Debug, then press **F5**. The pre-launch task runs `pnpm run compile` to build the extension and webviews in `dist`, including source maps for TypeScript breakpoints.
3. Open an R file or run an R command in the Extension Development Host to activate vscode-R. Ensure the **R Syntax** extension (`REditorSupport.r-syntax`) is installed and enabled there.

For continuous rebuilding, run `pnpm run watch`. `pnpm run build` additionally installs the bundled `sess` R package; this is not required just to launch the extension debugger.

VS Code 1.140.0 bundles [JavaScript Debugger 1.140.0](https://github.com/microsoft/vscode-js-debug/releases/tag/v1.140.0), which fixes the [extension host attach regression in VS Code 1.139](https://github.com/microsoft/vscode-js-debug/issues/2420). Use the built-in **JavaScript Debugger** on VS Code 1.140.0 or newer. If you previously used **JavaScript Debugger Nightly**, disable Nightly, re-enable the built-in debugger (`ms-vscode.js-debug`) in the Extensions view, and run **Developer: Reload Window**.

If launching reports `Configured debug type 'extensionHost' is not supported`, ensure the built-in **JavaScript Debugger** is enabled in the launching window's profile and workspace. Disabling Nightly does not automatically re-enable the built-in debugger. To find it, search for `@builtin @id:ms-vscode.js-debug` in the Extensions view, select **Enable** (or **Enable (Workspace)** if it was disabled only for this workspace), and reload the window.

On VS Code 1.139, the regression can leave the development host paused before any extension activates; the launching window's extension host log shows `ECONNREFUSED ::1` and `Could not find any debuggable target`. Upgrade to VS Code 1.140.0 or newer, or use Microsoft's [JavaScript Debugger Nightly](https://marketplace.visualstudio.com/items?itemName=ms-vscode.js-debug-nightly) as a temporary workaround: disable the built-in **JavaScript Debugger**, enable Nightly, and reload VS Code.

## Formatting and linting

Run `pnpm run format` to format TypeScript files with Oxfmt, and
`pnpm run format:check` to check formatting without changing files. CI runs the
same check for pull requests and pushes to `main`. Formatting currently applies
to TypeScript files only (`.ts`, `.tsx`, `.mts`, and `.cts`); other file types,
including JavaScript, JSON, Markdown, YAML, C, and EJS files, are not formatted.
R files are formatted separately, as described below.

The checked-in `.oxfmtrc.jsonc` is shared by the CLI and the recommended Oxc
VS Code extension, and its `ignorePatterns` restrict both to TypeScript files.
TypeScript files use four-space indentation and single quotes. Import and
`package.json` sorting are disabled. The CLI also respects the repository's
`.gitignore` files, so generated bundles, compiled tests, and dependencies are
excluded from `pnpm run format` and `pnpm run format:check`. The editor
integration does not apply `.gitignore`, so it can still format generated files
under `out/` or `dist/` if you open and save them.

Workspace settings select Oxc as the formatter and enable format on save for
TypeScript. Run `pnpm run lint` and `pnpm run typecheck` separately to check
TypeScript code.

R files are formatted and linted with [Arity](https://arity.cc), which
`pnpm install` provides, so no R installation is needed. Run `pnpm run format:r`
to format them, `pnpm run format:r:check` to check formatting without changing
files, and `pnpm run lint:r` to lint them. `pnpm exec arity lint --fix .` applies
the safe fixes. The configuration is in `arity.toml`. CI runs both checks, and
also runs lintr with the `.lintr` files in `R/` and `sess/`; layout is left to
the formatter, so lintr does not check line length or indentation.

## Building bundled sess

Builds require Git and a checkout with HEAD. `scripts/prepare-sess.js` fingerprints
`sess/` using a temporary Git index and exports the same snapshot to
`dist/resources/sess/`, excluding untracked ignored files. It stamps only the
generated DESCRIPTION; source files and the developer's index remain unchanged.
A clean checkout matches `HEAD:sess`, so extension-only changes retain the identity.

Compile and VSIX packaging prepare this copy, and `pnpm run build` installs it.
Watch mode prepares it at startup; restart the watcher after editing `sess/`.
R-universe's `sess/bootstrap.R` produces the same identity from committed sources.
Source DESCRIPTION enables pkgbuild's bootstrap hook; the prepared copy disables
it to avoid repeating preparation when installed through remotes.

`Config/vscode-R/source-revision` controls installation independently of package
versions and the runtime `protocol_version` handshake. vscode-R installs only
the bundled snapshot; missing Imports come from the configured repository.
Ordinary terminals and manual attach ask before installing a missing or different
copy. They install into an extension-managed library, keep normal `.libPaths()`
unchanged, and explicitly load the matching namespace; exact matches in normal
libraries remain usable. Preparation and installation use the target R's
platform, version, and normal libraries; when needed, R asks the extension for
consent. R Interactive prepares its separate runtime as part of starting an
Interactive session. Run the source/bootstrap checks with
`pnpm run test:sess-source`, or just the base-R identity checks with
`pnpm run test:sess-identity`.

## Updating the webR viewer dependency

The data and list viewers use a private copy of jsonlite's Wasm namespace so
they can open before a user installs any packages. When updating the jsonlite
entry in `src/webr/packages.json`, run `python3 scripts/update-webr-viewer-jsonlite.py`
and commit the regenerated archive. The script verifies the upstream digest.
A local copy of the upstream archive can be passed as its first argument.

webR table and list handles use jdv 0.1.1's R 4.6 Wasm library and CRAN R
sources. Run `node scripts/build-webr-viewer-jdv.cjs` with the locked webR
dependency installed to rebuild `src/webr/resources/viewer-jdv.tgz`. The script
checks both upstream SHA-256 digests; its two optional arguments are local
copies of the CRAN source tarball and R-universe Wasm binary. The R sources
use the private namespace `vscodeRjdv` so the user's session can install and
load its own version of jdv. The original compiled library and license notices
are included in the archive.

## Testing the webR language service

After compiling the extension, set `VSCR_ACTIVATION_CASES=webr-language` and run
`pnpm run test:activation` to exercise explicit webR selection in an isolated
VS Code profile. This case sets an invalid native R path to verify that
`r.lsp.runtime` set to `webR` bypasses native discovery. It downloads the
pinned webR assets. It checks Outline and Go to Definition across two unsaved R
documents, then edits a declaration and checks the new symbol.

## Testing VS Code for the Web

Run `pnpm run test:web` for the headless Chromium suite. The test runner downloads VS Code for the Web, the R syntax extension, and Playwright's Chromium. The first R session fetches the pinned webR assets and package library over HTTPS. Linux CI images also need the Playwright browser system dependencies. To provision Chromium and its system dependencies explicitly for the tested runner, run `pnpm dlx playwright@1.65.1 install --with-deps chromium` before the suite.

Run `pnpm run test:web:project` to exercise the portable webR project workspace in Chromium.

The suite opens virtual and unsaved documents, runs editor commands, transfers files, exercises cancellation on a cross-origin isolated workbench, and reopens a saved Interactive transcript. Manually testing a browser development extension on `vscode.dev` can prompt for notebook trust when opening a notebook for the first time.

### Releasing the webR language service

The VSIX bundles `src/webr/resources/languageserver.tgz`, a complete R package
for webR 0.6.1 / R 4.6.0. The package exports `languageserver::run_embedded()`
and includes the matching compiled parser. Record the upstream Git commit in
`sourceRevision` and the archive SHA-256 in `src/webr/packages.json`. Desktop
and browser extension hosts verify the bundled bytes before starting the server.

The [rebuild instructions](scripts/webr-languageserver/README.md) cover the
compiler, package assembly and verification. After updating the archive, run
the open-document activation tests above.

## Testing R Interactive

The [architecture and backend contract](src/interactive/README.md) live beside the implementation. User setup and behavior belong in the [R Interactive documentation page](https://reditorsupport.github.io/vscode-R/features/r-interactive).

Use Linux, macOS, or Windows for managed Interactive runtime tests, with R and arf 0.7.2-rc.1 or later. Running `mise install` in `src/test/node` installs the arf version pinned in `src/test/node/mise.toml`, which CI also uses. Bundled sess is pure R and needs no compiler when its Imports are already installed; missing Imports are installed from the configured repository. Windows uses detached supervision for managed Interactive sessions. From the repository root, after installing pnpm dependencies, prepare a test library:

```sh
export R_LIBS=/path/to/test-library
mkdir -p "$R_LIBS"
Rscript -e 'install.packages(c("remotes", "languageserver", "lintr", "styler", "renv"))'
pnpm run build
Rscript -e 'tinytest::test_package("sess")'
```

`pnpm run build` installs the bundled sess and its dependencies, including suggested packages, into the selected R library. jgd checks need the jgd and systemfonts packages; standard graphics uses svglite or PNG. Runtime suites build private pure R sess installations and use disposable sessions/libraries. Keep `R_LIBS` set for the commands below.

To measure sess coverage, install covr 4.0.0 and xml2 in the same test library:

```sh
Rscript -e 'remotes::install_version("covr", version = "4.0.0", dependencies = NA, upgrade = "never"); install.packages("xml2")'
pnpm run coverage:sess
```

The command prepares a disposable sess bundle and runs its tinytest suite under covr. Open `dist/coverage/sess/report.html` to inspect uncovered code; keep the adjacent `lib` directory with the HTML report. The output also includes Cobertura XML, an R coverage object and test logs. The R workflow runs this check on Ubuntu and uploads the full directory as `sess-coverage`, with the line coverage percentage in the job summary. Test or tooling failures fail the check; there is no minimum coverage percentage. Install sess's suggested packages for a comparable local result. This measures the R package tests; separate extension and arf runtime tests do not contribute to this report, and platform-specific paths can remain uncovered.

```sh
pnpm run test:interactive
ARF_PATH=/path/to/arf pnpm run test:interactive
VSCR_TEST_STATIC=1 pnpm run test:interactive
pnpm run pretest
VSCR_TEST_TMUX=1 pnpm exec mocha out/test/node/interactiveRuntime.test.js --ui tdd --timeout 60000 --grep "standalone agent survives its launcher process exiting"
```

Inspection runs as arf handler calls, whose output is captured. Tests that need to know when inspection code has started should have the R code write a file rather than wait for output.

The provider is arf. `ARF_PATH` selects its executable; `VSCR_TEST_STATIC=1` selects standard graphics. The tmux variant needs tmux and exercises a real supervised agent, as Linux CI does. These variables can be combined. Check skipped tests when assessing coverage: a missing optional runtime or package is not a verified pass for that feature.

`pnpm run test` prepares the bundle and test files, runs `src/test/node/` directly
in Node/Mocha, then runs the extension-host suites.
`pnpm run test:interactive` prepares and runs only the Node suites, including
supervision. After preparing once with `pnpm run pretest`, use `pnpm run test:node`
and `pnpm run test:extension` to rerun either layer without rebuilding.

Run `pnpm run test:activation` after compiling to check activation in fresh
VS Code windows. It verifies that unrelated workspaces and Python Interactive
windows keep vscode-R inactive, and that R files, commands, terminal profiles,
tasks, notebooks, and restored native R Interactive inputs activate it. It also
checks that a persistent R terminal retains its process and workspace across a
window reload, then reconnects after explicit R activation. This case needs R
and the `sess` Imports installed, and installs the bundled package into a
temporary library. Each case uses temporary profiles without the normal suite's
forced activation.
`VSCR_ACTIVATION_VSCODE` selects an existing VS Code executable; otherwise the
runner downloads current stable. `VSCR_ACTIVATION_CASES` selects a comma-separated
subset of cases from `scripts/test-activation.cjs`. On headless Linux, use
`xvfb-run -a pnpm run test:activation`.

To debug extension-host tests, select **Extension Tests** in Run and Debug and
press **F5**. The pre-launch task runs `pnpm run pretest`, and the debugger then
asks which `.vscode-test.mjs` configuration to run (`provider-tests`,
`editor-command-tests` or `interactive-integration`). One launch runs only the
selected configuration, with the same files, Mocha options and launch arguments
as `pnpm run test:extension`. Unlike the CLI, it runs in the current VS Code and
does not install extension dependencies, so the **R Syntax** extension must
already be installed. `interactive-integration` also needs the R and arf setup
described above, and stops at its first failure, because its tests share R
sessions that a failed or timed-out test may leave changed.

Alternatively, the optional
[Extension Test Runner](https://marketplace.visualstudio.com/items?itemName=ms-vscode.extension-test-runner)
extension (`ms-vscode.extension-test-runner`, in the workspace recommendations)
lists the same configurations in the Testing view, so individual tests or suites
can be run or debugged from there after `pnpm run pretest`.

PR CI, main pushes and manual runs execute the full supported suites on every
OS. Linux and macOS run the same Node and Interactive editor tests, including
the actual VS Code Electron runtime check with no Node executable on PATH and
successful session creation using the default VS Code runtime.
Windows also runs managed Interactive runtime/editor tests and the tests that
discover and adopt existing arf sessions; individual Unix shell fixtures remain excluded. Linux additionally runs the tmux launcher survival case
once with tmux enabled and uses Xvfb for extension-host tests. Source/bootstrap
checks, installed identity verification and sess package tests run on every OS.

For just the Interactive editor suite, compile the tests and run:

```sh
pnpm run pretest
pnpm exec vscode-test --label interactive-integration
```

On headless Linux, run the editor command under `xvfb-run -a`. When run from the CLI, the test configuration installs R Syntax in the test profile. [runtime-lifecycle.cjs](src/test/examples/README.md#editor-runtime-lifecycle) separately checks persistence across full application exit and different editor versions. Use it with the minimum VS Code version from `package.json` and current stable when changing runtime launch or reconnection.

### Browser renderer

After `pnpm run compile`, serve the repository from its root, for example:

```sh
python3 -m http.server 8765 --bind 127.0.0.1
```

Open <http://127.0.0.1:8765/src/test/browser/interactiveRenderer.html>. The harness checks table paging/filtering, stale responses/retries, offline controls, plot export, Unicode SVG, menu disposal, image failures, and sandboxed HTML. Repeat with `?theme=light&width=narrow` and `?theme=contrast`; verify native Tab/Shift+Tab navigation and Enter/Space activation manually. Execution success alone does not establish rendering or widget interaction.

### Analysis and remote lifecycle checks

The [analysis fixtures](src/test/examples/README.md) document public/research examples, reference plots, widget checks, and large-table allocation measurements. Keep repeatable procedures there; record dated results and environment-specific limitations in the PR discussion.

For changes to persistence or supervision, also exercise the intended Remote SSH host: create managed arf sessions, adopt an existing terminal arf, create distinct objects, and submit jobs that stream text and plots. Close VS Code and disconnect SSH during execution, then reconnect. Verify the same R PIDs and objects, retained output, session isolation, usable plots, and no duplicate evaluation. Check that the adopted terminal remains usable and that stop/restart targets only the selected session. Local process tests do not establish server-specific logout, systemd, or network behavior.

## Release versioning

Stable releases use an even minor version (for example, `3.0.2` or `3.2.0`).
The release workflow rejects odd minors, non-numeric versions, and tags that do
not match `package.json`. Stable patch releases remain independent of daily
pre-releases.

Daily pre-release publishing in `.github/workflows/release.yml` runs at 03:23 UTC. It skips commits
already covered by a successful daily run, runs the existing build, lint and
all-OS tests, and publishes only the verified pre-release VSIX. The GitHub
`latest` development VSIX continues to update on every verified push.

`.github/scripts/extension-version.js prerelease YYYY-MM-DD` rewrites `package.json`
only in the packaging checkout. It uses the next odd minor after an even minor,
or keeps an explicitly selected odd minor, with a UTC `YYYYMMDD` patch:
`3.0.1` → `3.1.20261006`; after releasing `3.2.0`, builds use `3.3.YYYYMMDD`.
Keep the base version in `package.json`; do not commit generated daily versions.
For development toward `4.0.0`, maintainers can explicitly set the base version
to `3.999.0`, then change it to `4.0.0` for the stable release.

The workflow uses Trusted Publishing (OIDC) via the `vs-marketplace` and `open-vsx`
GitHub environments to publish the same VSIX
to the VS Code Marketplace and Open VSX Registry. Both publications must succeed
for the daily run to count as successful.
Retries retain the original run's UTC date and tolerate an already-published
version in either registry, allowing a partially failed publication to recover.
A retry older than a successful daily run is skipped. No Git tags or
version-bump commits are created by daily publishing.

Run `node --test .github/scripts/extension-version.test.js` to test version generation
and stable-release validation without installing dependencies.
