# Changelog

## 3.8.0 - 2026-12-26

### Compatibility and upgrade notes

- On desktop, if no R path is configured and R cannot be found, R and R Markdown files now use **experimental** language features from webR, a WebAssembly build of R. The first use downloads webR and its packages from the internet. To disable this fallback, set `r.lsp.runtime` to `"native"` and reload the window. (#2004, #2083)
- The VS Code data and list viewers now require jdv 0.1.2 or later. If needed, vscode-R offers to install it when you start or attach an R terminal, start an arf session, or first connect R Interactive to an existing one. (#2074)
- If an R terminal has an older sess or jdv loaded, save your work and restart R before attaching it again. Restarting R discards in-memory objects.
- You can still reconnect to running R Interactive sessions. To use function views and S7 property completion there, start a new arf session or save your work and restart the current one.
- After `$` or `@`, members from the live R session are now suggested automatically only when higher-priority completion providers, such as a language server, have no suggestions. Run the new **R: Complete from R Session** command to choose from the live members directly. (#2063)

### New features

- **Experimental:** R Interactive can run on webR, without installing R or arf. Choose **webR** when you create a session. (#2005, #2007)
- **Experimental:** vscode-R now runs in VS Code for the Web, such as vscode.dev, with language features and R Interactive on webR. (#2006)
- Viewing a function or method from the Workspace viewer or with `View()` shows its definition again, now in a read-only editor. Symbols, formulas, and calls open the same way. Each tab keeps a snapshot of the object. (#2073, #2074)
- The Workspace viewer now shows the class and available dimensions of Arrow and Polars objects, such as `FileSystemDataset: ? x 3`, without scanning data to count rows. Polars lazy frames show only their class. (#2072)
- Turn off the new `r.session.editorFeatures` setting to stop automatic completion, hover, and signature help from the R session while keeping the Workspace viewer. (#2064)
- Session completion after `@` now includes S7 properties. (#2061)

### Improvements and bug fixes

- Session completion no longer mistakes methods of objects such as Arrow tables and Polars data frames for columns, and it quotes names that need backticks. (#2061, #2062)
- Hover information from the R session is now labeled and can appear alongside documentation from other providers. (#2064)
- In the data viewer, column types and the full values of clipped cells now appear on hover or keyboard focus. **Reset view** now restores the default page size. (#2097)
- A variable that cannot be read no longer prevents the Workspace viewer from listing the others. It is shown as `(unavailable)`. (#2076)
- Fixed a `could not find function "head"` warning when R starts with a named list or data frame in the global environment. (#2056)
- Fixed standard plots after changing the working directory when `TMPDIR` is a relative path. (#2078)
- In remote windows, a terminal opened from the **R Terminal** profile now takes focus. (#1839)
- R Help now reports a failed topic lookup once, with the cause. (#2096)
- Commands now handle missing arguments and outdated chunk positions safely, and commands that need keybinding arguments no longer appear in the Command Palette. (#2096, #2114)
- Missing dependencies of sess are now installed from all configured R repositories, not only `CRAN`. On Linux, this allows binary packages from Posit Public Package Manager. (#2079)
- For arf sessions, R Interactive now uses repositories set in `Rprofile.site` or in the `.Rprofile` of your home directory to install the dependencies of sess, and can install jdv from Posit Public Package Manager binaries on Linux. (#2080)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v3.6.0...v3.8.0>

## 3.6.0 - 2026-12-13

### Compatibility and upgrade notes

- Restart R terminals that VS Code started before the update so that they load the new sess. In other R consoles, update sess before attaching again. (#2014)
- Reload VS Code windows still running an older extension version before they take control of an R Interactive session. (#2015)
- R features now require a trusted workspace. In Restricted Mode, only R syntax highlighting is available. (#1996)
- The VS Code data and list viewers are now provided by jdv 0.1.1 or later instead of sess. If jdv is unavailable, R keeps its standard `View()` function. (#1879, #2028, #2037)
- The data viewer now scrolls continuously by default. Set `r.session.data.pageSize` to a positive value to enable pagination. (#2038)
- Older R Interactive notebooks convert their saved data previews to static output when opened. Rerun a cell to browse its data again. (#2028)
- The data viewer now reads Arrow and Polars data as Arrow streams instead of converting them to R data frames. These views are forward-only and cannot be sorted or filtered. (#1879, #2037)
- In the list viewer, `View(x$child)` now opens the child as the root, without `x` in the breadcrumbs. Open `View(x)` to browse its other children. (#2028)
- Workspace **View** no longer types `View()` code into the R console, so a user-defined `View()` is not called. (#2030)
- R Interactive now requires arf 0.7.2-rc.1 or later. `r.interactive.arfPath` must point to arf itself or to a wrapper that replaces itself with arf (`exec`). (#1950, #1991)
- R Interactive no longer stops an attached arf running in a terminal. End R in that terminal instead. (#1987)
- In remote windows, `r.interactive.arfPath` is no longer read from local user settings. If you set it there for a remote host, move it to the remote or workspace folder settings. (#1988)
- The R Interactive session agent now requires Node.js 22 or newer. If `r.interactive.nodePath` points to an older Node.js, update it or clear the setting to use VS Code's runtime. (#2033)

### New features

- R terminals and R Interactive now offer to install jdv into a vscode-R-managed tool library when they start or attach. (#2027)
- On R 4.6 or later, the data viewer opened by `View(df)` or Workspace **View** on a top-level variable updates when the variable is reassigned. Use **Follow** to pause or resume. Arrow and Polars stream views do not follow. (#1879, #2030)
- The data viewer opens more Arrow and Polars objects, including Arrow datasets, record batch readers, and dplyr queries, and Polars LazyFrames. (#1879, #2037)
- Each R session now has its own plot viewers. Devices using the same backend (jgd or httpgd) share a history within the session that survives closing a device and reloading the window while R keeps running. (#1932)
- R Interactive now runs on Windows, including connecting to an existing arf session. (#1953, #1990)
- `r.interactive.arfPath` can be set per workspace folder. (#1988)
- **R package: Generate C/C++ configuration** now includes the package's own `inst/include` directory. (#2035)
- The documentation is now on a [website](https://reditorsupport.github.io/vscode-R/). (#1942, #1948)

### Improvements and bug fixes

- Hover and completion no longer run the code at the cursor, which could cause side effects or hang R. (#1949, #1952)
- vscode-R now activates on demand, including when you open an R workspace, edit an R or R Markdown file, display an R view, or run an R command. By default, saved R Interactive sessions reconnect on activation. Help starts on its first request. (#1954, #1996)
- Interrupting an idle R Interactive session no longer ends it. (#1950)
- In R scripts, Ctrl/Cmd+Shift+Enter runs only the current `# %%` chunk, or the whole script outside a chunk. (#1995)
- Improved R Interactive Workspace refresh, jgd discovery in personal and project libraries, and session cleanup. (#1976, #1978, #1980, #1991)
- Improved attaching and reconnecting R terminals after VS Code restarts, and R terminals keep the user's R profile selection. (#1973, #1994, #1997)
- The R language server no longer starts without R or keeps running after its document closes during startup, and stopping it no longer shows an error on Windows. (#1955, #1979, #2002)
- Prerequisites install into the user library when the default library is read-only, and installing jgd explains how to set a CRAN mirror. (#1912, #1993)
- Fixed text, raster images, and PNG export in the jgd viewer. (#1963)
- Fixed R executable paths whose workspace or home directory contains `$`. (#2018)
- Fixed R Markdown and Rd syntax highlighting, and R Markdown completions of names containing dots. (#1947, #2019, #2032, #2036)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v3.4.0...v3.6.0>

## 3.4.0 - 2026-11-09

### Compatibility and upgrade notes

- Raised the minimum supported VS Code version to **1.101.0** (Node.js 22). (#1850, #1906)

### New features

- Terminal startup and manual attachment now offer to install `jgd` and `rstudioapi` into a vscode-R-managed tool library, with consent, without modifying user or project libraries. (#1907, #1909)

### Improvements and bug fixes

- Improved workspace refresh, R Interactive output, and editor responsiveness. (#1908, #1921)
- Improved session startup reliability and fixed Help navigation and plot loading. (#1921)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v3.2.2...v3.4.0>

The comparison also lists #1911, which was already released in 3.2.2 via a backport.

## 3.2.2 - 2026-10-26

- Restored httpgd plot and local help rendering with EJS 7. (#1911)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v3.2.1...v3.2.2>

## 3.2.1 - 2026-10-24

### Improvements and bug fixes

- Accepting a function or method completion that inserts parentheses now opens signature help, respecting `editor.parameterHints.enabled`. (#1878)
- Fixed session column completion in grouped and nested pipelines, including native R pipes and magrittr pipes. (#1901)
- Added an explicit **Apply** button and **Blank** option for filtering logical columns in the data viewer, including missing (`NA`) values.
- Fixed R Interactive plots disappearing during incremental output updates. (#1888)
- R Interactive execution timing now includes final output delivery and is retained across reconnects. (#1888)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v3.2.0...v3.2.1>

## 3.2.0 - 2026-10-15

### Compatibility and upgrade notes

- Lowered the minimum supported VS Code version from 1.110 to **1.98.2**. (#1832, #1855)
- The httpgd backend now requires **httpgd 2.0.1 or later**. (#1855)
- `sess` now requires IPC protocol 2 and an exact bundled source revision; restart R if a different `sess` is already loaded. (@Fred-Wu, #1819, #1840, #1856)
- When using isolated R libraries (e.g. with renv), install any missing R package dependencies of `sess` in each environment's library. (#1856)
- Removed `sess::register_hooks()` and the `use_httpgd`/`use_jgd` arguments; use `sess::connect(plot_backend = ...)` instead. (#1847)
- Plot backend settings are no longer synchronized between machines by Settings Sync. (#1817)

### New features

- Added paged list and vector viewers with nested expansion, parent/child navigation, and reset controls. (@Fred-Wu, #1835)
- Data and list viewers stay bound to their source session and show its R version and process ID. (@Fred-Wu)
- HTML Viewer now reuses a tab per session, with output history, navigation, removal, and restoration after closing the tab or reloading VS Code. (#1852)
- Added `r.plot.backend: "native"` to preserve R's configured graphics device while retaining other session integrations. (#1817)
- `sess` setup now uses the target R process and asks before installing into a managed library, leaving user and project libraries unchanged. (#1856)
- Added `options(sess.quiet = TRUE)` to suppress successful connection messages. (#1795)
- **Experimental:** Persistent R Interactive sessions with retained history, rich outputs, and automatic input formatting; requires arf on Linux/macOS, with Windows and console input/debugger prompts currently unsupported. (#1805, #1830, #1835, #1867)

### Extension API

- Added `getRExecutablePath(resource?)` to resolve the configured R executable. (#1813)
- Added `session.prepareAttachment()` to prepare managed `sess` in an extension-owned R process, including through a local proxy endpoint. (#1868)
- Extended `session.activate(sessionId, { terminal })` to route Workspace actions to extension-owned terminals; bindings must be renewed after reconnecting. (#1837)
- Added `onDidChangeSessionConnection`, `getSessionReference()`, attachment/connection IDs, and selection controls (`autoActivate`, `select`). (#1870)
- Added `session.registerTerminalIntegration()` to delegate manual attachment recovery to external terminals without bypassing their transport. (#1871)

### Bug fixes

- Prevented unintended R code evaluation when hover or completion has no valid expression range. (#1803)
- Initial code submission now waits for the terminal's own session attachment and package preparation. (#1821, #1856)
- Applied configured R library paths before looking for `renv` in language server and help processes. (#1797)
- Prevented overlapping standard plot renders and stale results after session switches or viewer changes. (#1844)
- Fixed stale viewer disposal/responses, custom list extraction, and duplicate evaluation of active bindings. (@Fred-Wu)
- Fixed HTML Viewer search, fragment links, authored HTML preservation, and navigation blocked by missing load confirmation. (#1852)
- Fixed Interactive dependency loading in isolated libraries and preserved cells and drafts across reloads. (#1843, #1861)
- Removed duplicate startup prompts and unwanted `TRUE`/`FALSE` output. (#1795, #1864)
- Manual attachment now handles R errors and interrupts while keeping the R prompt usable. (#1868)

### Internals and development builds

- Added daily pre-releases to the VS Code Marketplace and Open VSX after successful verification. (#1833, #1834)
- Reduced VSIX assets and runtime dependencies, including replacing `httpgd-js` with built-in transports. (#1849, #1855)
- Updated build tooling, shared release verification, and dependencies, including security fixes. (#1792, #1814, #1818, #1823)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v3.0.1...v3.2.0>

## 3.0.1 - 2026-09-28

- Bump version of both the extension and `sess` to `3.0.1` so users who installed an earlier `3.0.0` pre-release build of `sess` (before its connection protocol was finalized) are prompted to reinstall `sess`. (#1794)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v3.0.0...v3.0.1>

## 3.0.0 - 2026-09-27

`v3.0.0` of the R Extension for VS Code is a major release. It introduces a
significant architectural change via the (new)
[**`sess`**](https://github.com/REditorSupport/vscode-R/tree/main/sess) R
package, which powers faster and more robust communication with the underlying R
session. In turn, this has allowed us to close numerous long-standing bugs, as
well as enable a variety of ancillary improvements and feature requests. The
extension bundles its own copy of `sess` and will offer to install it (on your
behalf) if it is missing or outdated. See the
[`sess`
README](https://github.com/REditorSupport/vscode-R/tree/main/sess#readme) for
more details.

### Highlights

- **More reliable R sessions:** Session communication now uses `sess` with
  local sockets or named pipes. Managed R sessions can reconnect after a VS
  Code window reload, and workspace updates no longer delay code submission
  when the environment contains large objects.
- **More flexible plot viewing:** `r.plot.backend` selects `jgd`, `httpgd`, or
  the standard graphics device. Automatic selection prefers `jgd` when
  installed, then `httpgd`, then the standard device.
- **Faster, more capable data and workspace viewers:** Data rows and workspace
  objects load on demand, including Arrow and Polars data frames in the data
  viewer, which also gains column controls, filtering, and row counts.
- **R Markdown and RStudio API:** YAML parameters are evaluated before running
  R Markdown code, and `rstudioapi::showPrompt()` and
  `rstudioapi::askForPassword()` are now supported.
- **Improved console configuration:** Console and background R executables can
  be set separately, including executable names found on `PATH`.

### Breaking changes

- **VS Code 1.110 or later is now required.**
- The session watcher has been rewritten around the new `sess` package, which
  replaces the R scripts that previously lived under `~/.vscode-R/`. The
  extension and R now talk over a local socket (Unix) or named pipe (Windows),
  rather than by watching files. For most users, this change should be
  invisible apart from being faster and more reliable. However, users who
  customized the old session watcher should note the following:
  - The R-side `vsc.*` options (e.g., `vsc.plot`, `vsc.viewer`, `vsc.browser`,
    `vsc.row_limit`) are no longer read. Use the equivalent `r.*` VS Code
    settings instead.
  - The `~/.vscode-R/init.R` script and the **R: Attach Active Terminal**
    command have been removed.
- Live Share integration has been removed, including its commands and
  `r.liveShare.*` settings. (#1684 @randy3k)
- Several settings that no longer had any effect have been removed:
  `r.helpPanel.rpath`, `r.session.useWebServer`, `r.session.data.rowLimit`
  (superseded by on-demand loading in the data viewer), `r.session.objectLengthLimit`,
  `r.session.objectTimeout`, `r.session.levelOfObjectDetail`, and
  `r.workspaceViewer.showObjectSize`. (#1713, #1734 @Fred-Wu, #1762 @eitsupi)

### Renamed settings

Several settings have been given clearer, platform-independent names. The old
names are deprecated but still work, so existing configurations will continue
to behave as before. If both are set, the new name takes precedence (within the
same user/workspace scope).

| Old (deprecated)       | New                   |
|------------------------|-----------------------|
| `r.rpath.<platform>`   | `r.executablePath`    |
| `r.rterm.<platform>`   | `r.consolePath`       |
| `r.rterm.option`       | `r.consoleArgs`       |
| `r.rtermSendDelay`     | `r.consoleSendDelay`  |
| `r.plot.useHttpgd`     | `r.plot.backend`      |

(#1733, #1735, #1762 @eitsupi)

### New features

#### Plot viewer

- New `r.plot.backend` setting for choosing the plot viewer: `"standard"`,
  `"httpgd"`, `"jgd"`, or `"auto"` (the default). The latter picks the best
  available backend, trying [jgd](https://github.com/REditorSupport/jgd) first
  (see next bullet), then httpgd, then the standard viewer. Changes should take
  effect without reloading VS Code, and you'll get a warning if the requested
  backend isn't installed. This supersedes the old `r.plot.useHttpgd` setting,
  which is deprecated but still respected (see "Renamed settings" above).
  (#1706, #1716, #1766 @grantmcdermott, #1733 @eitsupi)
- Native integration with the lightweight `jgd` graphics device, including
  plot history and export. Only the `jgd` R package is needed; no separate VS
  Code extension required. See the `r.plot.jgd.*` settings for history and
  export options. (#1706 @grantmcdermott)
- The standard plot viewer now re-renders plots to fit the viewer panel as it
  is resized, rather than displaying a fixed-size image. It also produces
  crisp SVG output by default if the `svglite` package is installed, falling
  back to PNG otherwise. Use the new `r.plot.format` setting to choose
  explicitly. (#1684 @randy3k)
- Plot navigation commands (next, previous, zoom, export, etc.) are now hidden
  from the Command Palette, since they only apply to an open plot viewer. They
  remain available from the viewer toolbar. (#1762 @eitsupi)

#### R executable and console

- `r.executablePath` sets the R used for background tasks (e.g., the help
  server and package installation), while `r.consolePath` sets the interactive
  console. The latter makes it easy to use alternative consoles like
  [arf](https://github.com/eitsupi/arf) or
  [radian](https://github.com/randy3k/radian). Both accept either a full path
  or a bare command name on your `PATH` (e.g., `"R"` or `"arf"`), and support
  variables like `${workspaceFolder}`. If `r.consolePath` is unset,
  `r.executablePath` is used for the console too. (#1735, #1762 @eitsupi)

#### Data viewer

- Much faster for large datasets. Rows are loaded on demand as you scroll,
  rather than all at once. Arrow tables and Polars DataFrames are also
  supported. (#1703 @renkun-ken, #1717 @Fred-Wu)
- New column panel to search, show/hide, and pin columns, plus inline filters,
  a "clear all filters" button, row counts, and full-value tooltips. Columns
  fit the viewer width by default, and your view settings are remembered.
  (#1747 @Fred-Wu, #1765 @renkun-ken)
- Calling `View()` on the same object again refreshes the existing viewer tab,
  instead of opening a new one. The viewer also keeps its column layout if the
  column names, order, and types are unchanged. (#1707 @Fred-Wu, #1765
  @renkun-ken)

#### Workspace viewer

- Nested objects (lists, environments, pairlists, S4 and R6 objects, data
  frames) can now be expanded recursively. Large objects load 500 items at a
  time, with a "..." row to load more. (#1713, #1730 @Fred-Wu)

#### Session

- R terminals now reconnect automatically after reloading the VS Code window.
  (#1764 @eitsupi)

#### Other

- `rstudioapi::showPrompt()` and `rstudioapi::askForPassword()` are now
  supported. (#1684 @randy3k)
- R Markdown `params` from the YAML header are now evaluated before running
  code chunks. (#1684 @randy3k)
- The extension now activates when an R or R Markdown file is opened, not just
  when a workspace contains one. (#1768 @ThomasSoeiro)
- New R documentation files default to the `.Rd` extension. (#1773
  @ThomasSoeiro)

### Bug fixes

- Fixed lag when sending code to the console while the workspace contains many
  or large objects. (#1713, #1720 @Fred-Wu)
- The data viewer no longer displays very small numbers as `0`. (#1738, #1757
  @Fred-Wu)
- Fixed various `rstudioapi` emulation issues, including viewer routing.
  (#1684 @randy3k)
- Removed the spurious "No text editor active" warning. (#1704 @renkun-ken)
- The help viewer no longer disables TLS certificate validation when fetching
  from CRAN. (@tomaioo)
- Session files are now created with owner-only permissions. (#1705
  @renkun-ken)
- `r.session.viewers.viewColumn.helpPanel` is now respected for help pages
  opened from R, including `"Disable"`. (#1762 @eitsupi)
- Language server diagnostics now ignore virtual and deleted files.
  (#1697 @toscm)
- When the session watcher is disabled, the warning now links to the relevant
  setting rather than an empty wiki page. (#1760 @Fred-Wu)

### Internals

- New integration test suite. (#1684 @randy3k)
- Modernized CI, including Node.js 24, updated GitHub Actions, and Dependabot
  updates for workflow dependencies. (#1731, #1771 @eitsupi)
- The `sess` R tests use
  [tinytest](https://github.com/markvanderloo/tinytest). (#1706
  @grantmcdermott)

### Organization

- New maintainers with write access: @eitsupi, @Fred-Wu, and @grantmcdermott.
- The [jgd](https://github.com/REditorSupport/jgd) graphics device package
  has joined the REditorSupport organization.
- REditorSupport now has its own
  [R-universe](https://reditorsupport.r-universe.dev), providing up-to-date
  (dev) binary builds of our various R packages.
- The default branch has been renamed from `master` to `main`. Contributors
  should update their local clones and target `main` in pull requests.
  (#1103, #1775 @randy3k)

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v2.8.8...v3.0.0>

## 2.8.8 - 2026-03-24

### Features

- feat: change default of r.lsp.multiServer to false

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v2.8.7...v2.8.8>

## 2.8.7 - 2026-03-15

### Bug Fixes

- fix: correct r.term and r.path setting names in error message

### Features

- feat: support multi-root workspaces in single-server mode

### Other

- Allow bracketedPaste on win32 platform ([#1631](https://github.com/REditorSupport/vscode-R/issues/1631))
- feat: default to single language server for multi-root workspaces ([#1682](https://github.com/REditorSupport/vscode-R/issues/1682))

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v2.8.6...v2.8.7>

## 2.8.6 - 2025-05-31

### Other

- Syntax update and bump to 2.8.6 ([#1605](https://github.com/REditorSupport/vscode-R/issues/1605))
- Show sidebar icon only when extension is active ([#1579](https://github.com/REditorSupport/vscode-R/issues/1579))
- Move R and R markdown syntaxes to vscode-R-syntax ([#1606](https://github.com/REditorSupport/vscode-R/issues/1606))

### Refactor

- refactor: restructure files ([#1613](https://github.com/REditorSupport/vscode-R/issues/1613))

**Full Changelog**: <https://github.com/REditorSupport/vscode-R/compare/v2.8.5...v2.8.6>

See [CHANGELOG.old.md](https://github.com/REditorSupport/vscode-R/blob/master/CHANGELOG.old.md) for changes before v2.8.5.

<!-- generated by git-cliff -->
