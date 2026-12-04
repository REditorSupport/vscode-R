# R Interactive

See [webR capabilities](./webr.md) for desktop and browser features.

R Interactive runs R independently of the VS Code extension host. Each session has its own Interactive window, execution queue, environment, retained transcript, plot service, and private agent. Reloading VS Code, closing a tab, or losing an SSH connection does not terminate R.

::: warning Experimental
R Interactive was introduced in vscode-R 3.2.0 ([PR #1805](https://github.com/REditorSupport/vscode-R/pull/1805)). The feature and its `r.interactive.*` settings may change in future releases.
The webR backend is experimental. Its implementation and behavior may change substantially between releases.
:::

## Requirements and setup

Use **VS Code 1.101.0 or newer**. R Interactive supports Linux, macOS, and Windows, including [connecting to an existing arf session](#connect-to-an-existing-arf-session). Existing R terminal workflows remain available.

For Remote SSH, install this extension **on the remote host**. The session agent uses the extension host’s bundled Node.js runtime on that host. On desktop it uses VS Code’s Electron runtime in Node mode. A separate Node.js installation is optional.

Choose **webR** to run R in WebAssembly with no native R or arf installation. Relative paths such as `source("helpers.R")` and `read.csv("data.csv")` use the session’s project directory. Writes to that directory are visible on the host. Use `install.packages("ggplot2")` and then `library(ggplot2)`. The installer downloads compatible WebAssembly binaries and their runtime dependencies into the current session. For an alternative binary repository, pass its URL with `repos =`. webR-specific installation options are available through `webr::install()`. Static plots appear in the transcript. Workspace inspection and the native graphics devices described below are available with arf. [webR package installation](https://docs.r-wasm.org/webr/latest/packages.html)

**R: Open webR Session File…** opens the selected generation’s filesystem in VS Code. On desktop, **/project** opens the actual project on the R host, including a Remote SSH workspace. Files saved there remain on disk. Files in `/home/web_user` and `/tmp` live in the worker and are lost when that session stops or restarts. In VS Code for the Web, `/workspace` also lives in the worker. Use **Export File from webR…** to keep a browser result in the workspace.

You can run `file.edit("/tmp/notes.R")`, edit the file in VS Code, save it, and then run `source("/tmp/notes.R")` in the same session. Virtual R editors use the owning session for Run Selection and language features. A tab from an earlier generation cannot overwrite a file in its replacement. Reopen the current file to compare if R has changed it since your last read.

Use **R: New webR Project…** to keep scripts, data and results together in one
`.webrproj` file. Opening the file starts an Explorer workspace and a project
Interactive session whose working directory is `/project`. [Portable webR projects](./webr.md#portable-webr-projects)


Choose **arf** to use an installed R and its project libraries. On the R host, install:

- Native R and arf 0.7.2-rc.1 or later. The arf CLI is also used to list running arf sessions for adoption.
- R packages processx, later, jsonlite, and rstudioapi. Install languageserver for native language features, jgd and systemfonts for jgd graphics, and htmlwidgets/htmltools for HTML output. Static plots use SVG when `svglite` is available and PNG otherwise. The bundled sess package is pure R. Installing missing packages from source may require build tools.

For example, run in the R installation used on the server:

```r
install.packages(c(
  "processx", "later", "jsonlite", "rstudioapi", "languageserver",
  "jgd", "systemfonts", "svglite", "htmlwidgets", "htmltools"
))
```

### Agent runtime

The experimental `r.interactive.nodePath` setting provides an optional standalone Node.js override for compatible IDEs where the automatic runtime is unavailable, such as some code-server, OpenVSCode Server, or VSCodium configurations. Its default is empty, which selects the current extension host's runtime. Set it to a Node.js 18+ executable name on the R host's PATH or a path such as `/usr/bin/node`; `~`, `${userHome}`, and `${workspaceFolder}` are supported. An invalid explicit override is reported and must be repaired or cleared. The override is excluded from Settings Sync and restricted to trusted workspaces.

Runtime availability and version (Node.js 18+) are checked before installation or restart, so a failed check leaves the current R process running. If an editor update removes the automatic runtime, reload VS Code to select its current executable. Reconnecting to an existing agent does not launch or replace its runtime; new and restarted sessions reread `r.interactive.nodePath`.

### Native R packages and project libraries

The extension installs its bundled pure R sess into a private, content-addressed library when starting an arf Interactive session. It does not replace your installed sess package. Missing Imports are installed from the configured R repository; no global repository settings are changed. Installation diagnostics appear in the **R Interactive** output channel.

That private library is used only to load the bridge; it is not added to your session's `.libPaths()` or `R_LIBS`. Package installation follows ordinary R behavior: `install.packages()` defaults to the first library in `.libPaths()`, usually your user library. Startup files can customize that order, and an explicit `lib=` still takes precedence. The extension does not force a user-library destination over a project library.

The `jgd` backend uses the R installation and library paths reported by arf for package discovery and font metrics. You can install `jgd` and `systemfonts` in a personal library configured through `.Renviron` or `.Rprofile` on the R host.

Start the session in the renv project directory to load its `.Rprofile` normally. The bridge first looks for IDE support packages and the plot device in the session and private libraries. A bare renv project can hide a dependency that was already installed on the host when vscode-R prepared the bridge. The bridge reuses host paths reported by the `jgd` check when available. Otherwise, it queries the running R installation's default libraries only if a required namespace fails to load. Static graphics looks for optional `svglite` in the paths already available. The project keeps its library order, package installation destination, and `renv::snapshot()` behavior. Already-loaded namespaces keep their versions until restart.

Sessions created by older extension builds retain their original library order. Start a new session after updating to use this behavior. Restarting also applies it, but clears in-memory R objects; switching directories in an existing R session does not itself activate a different renv project.

### Process supervision

Typical remote settings:

```json
{
  "r.interactive.arfPath": "/home/me/.cargo/bin/arf",
  "r.interactive.supervision": "auto",
  "r.interactive.restore": true,
  "r.interactive.executionTarget": "auto"
}
```

Executable paths, storage location, supervision, graphics backend, and output/journal/asset size limits are excluded from VS Code Settings Sync by default because they depend on the R host. Execution target, table presentation, automatic reconnection, and history-length preferences can still sync.

Use the paths appropriate for your server. Linux `auto` prefers tmux when its executable is on the extension host's PATH. If tmux is missing or not executable, it uses a detached agent and records the fallback in the **R Interactive** output channel and agent log. Session Details shows **Independent process**. macOS and Windows `auto` also use a detached agent. Both webR and managed arf use the same agent supervision.

Selecting `tmux` or `systemd` explicitly requires `tmux` or `systemd-run` on the R host. Missing executables produce an actionable error before installing a runtime or stopping the current R process for restart. Install the selected supervisor or change `r.interactive.supervision` to `auto` or `detached`. New sessions and restarts use the current setting; merely reconnecting leaves the existing supervisor unchanged. If an installed supervisor fails to launch (for example, a systemd user service is unavailable), the error includes its diagnostics. The extension does not retry with another supervisor after a launch attempt, which could create duplicate R processes.

Detached launch goes through a short-lived bootstrap so the agent leaves the editor's process tree before launch completes; VS Code debugger auto-attach settings are removed. It survives VS Code reload/exit and an SSH connection closing, but server policies that terminate a user's processes at logout can still stop it. User systemd services also depend on the server's login/linger policy. No option preserves in-memory R objects across a host reboot or termination of the R process.

## Start a session

Run **R: New Persistent Interactive Session**, choose **webR** or **arf**, and name the session. Each session opens its own Interactive window; select it in **R → Interactive Sessions** to return to it. Multiple sessions execute concurrently; each runtime runs its submitted cells serially.

### Connect to an existing arf session

Adoption lists running sessions with `arf ipc list` and connects to their IPC sockets on the R host. It does not depend on a particular terminal multiplexer or session manager. Listing needs the arf CLI on the R host, found through `r.interactive.arfPath`, and runs with the extension host's environment. If you start arf with a custom `ARF_IPC_SESSIONS_DIR`, set the same absolute path for the VS Code server or extension host; only that directory is listed, not the default one as well. As arf requires, make that directory private to your user, particularly on a shared R host: arf keeps the permissions of a directory that already exists, and the extension connects to the sessions it lists. If the sessions cannot be listed, the session picker says so and offers to configure arf, and the R Interactive output shows the details.

1. Enable IPC in arf, in your preferred terminal or session manager. In an arf that is already running, type `:ipc start` at its prompt, which keeps the objects you have created there. To start a new arf with IPC, run `arf --with-ipc`.
2. Run **R: Connect Interactive to Session** and select the discovered arf PID and working directory.
3. Arf controls permission to execute visible IPC requests. Approve its prompt, or explicitly choose `:ipc send-policy allow` in that arf process if you want unattended editor submissions. The extension does not bypass this policy using silent evaluation.
4. Name the session. Its independent agent adopts the existing R process and preserves `.GlobalEnv`. An incompatible loaded `sess` is disconnected and unloaded before loading the private bridge; if another package prevents unloading, resolve that dependency in the terminal and reconnect.
5. Repeat for other arf sessions. Select an entry in **R → Interactive Sessions** to switch the active Interactive window and workspace viewer.

The agent itself runs under the separately selected supervisor (`tmux`, `systemd`, or a detached process). Stopping your original arf process ends its R session. **Stop Session** asks a headless arf to shut down and is refused by an arf that runs in a terminal; end R in that terminal instead. The extension never kills an attached arf process. Stopping the agent interrupts editor integration; it is not a checkpoint of the R heap. If an adopted arf outlives a failed agent, `sess::interactive_stop()` restores its terminal callbacks so that it can be adopted again.

### Configure managed arf sessions

The provider picker shows **arf** with its executable path when `r.interactive.arfPath` resolves to an executable file on this host (the remote server with Remote SSH). Otherwise, **Configure arf…** opens its setting without creating a session. Choose **webR** to start an Interactive session while arf is unavailable. The setting accepts names on PATH, absolute or workspace-relative paths, `~/`, `${userHome}`, and `${workspaceFolder}`. Configured paths containing spaces do not need quotes. Changing the setting takes effect the next time the picker opens; shell aliases are not executables.

The setting must name arf itself, or a script that replaces itself with arf using `exec` (for example, `exec arf "$@"`). A launcher that starts arf as another process and waits for it is not supported: the extension signals, and waits for the exit of, only the process it started. A managed session refuses such a launcher when arf reports a different PID, and asks you to change the setting. The arf it started may then still be running and need to be ended by hand.

New arf sessions save their resolved absolute executable path, so a later PATH change does not break restart. Restart checks that saved path, then the current setting if the executable moved, before stopping R. If neither is usable, it explains how to configure arf and leaves the current session running.

## Execution and editor behavior

### Session controls

- **R: Open Interactive Session** opens the session picker when run from the Command Palette. The picker checks saved agents without taking control and shows live status, provider, PID, working directory, and a short session ID. Unavailable agents are omitted, while their saved history remains on disk. The picker also offers **New persistent R session**. Selecting a session in the tree opens that session directly. Cancelling the picker leaves existing sessions unchanged.
- The session button and status bar identify the runtime directly, for example **webR: analysis · idle** or **arf: analysis · busy**. The Interactive Sessions tree also names the provider. The kernel chooser uses a compact version/provider/PID description and a second line for the working directory, host, and supervision. VS Code also uses that short description as the button tooltip; it does not expose a separate tooltip or arbitrary multiline descriptions. The full R version, PID, directory, host, supervision, executable, session ID, and controlling/observing status remain available in the status-bar tooltip and **Session… → Session Details**. The presentation refreshes during startup, execution, disconnect, stop, and restart without changing the selected kernel.
- The status bar shows the selected session, activity, queued cell count, connection state, and observer status. Select it to switch sessions or answer a waiting R input prompt. Right-click a session in **Interactive Sessions** for actions on that specific session, including rename, interrupt, queued-work cancellation, detach, and restart.
- The **Interactive Sessions** tooltip separates **Connection: Connected · controlling/observing** from process supervision. **Independent process** means R survives VS Code reload/exit; it does not mean the editor is disconnected. Unopened sessions show **Not open in this VS Code window**. Connection/control changes refresh the tooltip, including after reconnecting.
- Session age appears in the session list, connection/stop pickers, and kernel description as **<1m**, **30m**, **1h**, or **1d**. It refreshes once a minute; the tooltip includes the start time. Age uses the persisted start of the current process generation, so reloading preserves it and restarting resets it. The recorded process exit time keeps a stopped session's lifetime fixed.
- **R: Stop Selected Interactive Sessions…** in the Command Palette opens a checkbox picker with session names, PIDs, and directories. Use Ctrl/Cmd-click or Shift-click to select entries in **Interactive Sessions**, then click the header's stop icon or right-click **Stop Selected Interactive Sessions…** to stop that selection. With no tree selection, the header icon opens the picker. **R: Stop All Interactive Sessions…**, also in the view's **…** menu, targets running Interactive sessions in the configured registry on this host, including those without open tabs. Both ask once with the target list, retain history, and leave the current editor layout intact. Sessions controlled by another VS Code window are skipped; the result offers **Show Details** for failures. Use **Take Control** explicitly before retrying those sessions. Sessions created or restarted after confirmation opens are not added to its targets.
- The Interactive toolbar includes **Restart**, **Session…**, **History**, and **Clear Completed**, alongside VS Code's **Interrupt** control. **Session…** opens a searchable action picker for switching/creating sessions, rename/details, queued-work cancellation, input/control, plots/export/asset cleanup, disconnect, and stop. These actions target that window's notebook, even when another session or editor has focus. On narrow windows, VS Code moves excess actions into its toolbar overflow. The controls also work in the fallback R notebook and stay out of other kernels' notebooks.
- Restart and Stop confirmations name the affected session and explain that in-memory objects will be lost. Restart is available for managed webR and arf sessions; restart an adopted arf session in its original terminal or session manager, then reconnect. **Disconnect** leaves R running. **Clear Completed** retains active/queued cells, drafts, and saved history.
- When R stops, the Interactive window shows a **R session stopped** notice, including when R exits itself. Reopening the stopped session restores one notice along with its history. Restart keeps the same Interactive window, its input draft, edited cells, code, and output. A **R session restarted** boundary marks where the fresh process begins; subsequent execution uses that process. Source-document bindings and the existing kernel controls follow the replacement. A failed restart leaves an explanation and the transcript in place so it can be retried.
- **Search Interactive History** (`Ctrl+Alt+H`, or `Cmd+Alt+H` on macOS) searches admitted code in the session's durable history, including commands older than the restored window. Enter inserts a command into the input for editing and preserves any existing draft. Item buttons copy, run again, or navigate to the original source; the history button loads older matches. Disconnected and older agents use the locally restored history.
- **New Persistent Interactive Session** focuses the new session's input, preserving drafts in other sessions. Creating a target through **Run Selection** preserves source-editor focus.
- The cell toolbar provides icons for **Insert Cell Code into Interactive Input**, **Copy Cell Code**, and **Go to Interactive Cell Source**, with tooltips identifying each action. Insert preserves an existing draft; lifecycle notices cannot be inserted as executable R code. **Browse Interactive Plots** searches the plots in the restored transcript by their generating code and opens an enlarged view.
- **Cancel Queued Interactive Cells** leaves the running cell alone. **Clear Completed Interactive Cells** hides finished cells while preserving drafts, running/queued/uncertain work, and durable history. Hidden cells stay hidden during reconnect to the same view; reopening a detached view restores the history. R process exit automatically cancels undispatched cells.
- The native VS Code Interactive window provides an R input editor and execution history, without requiring Jupyter. If that window cannot be opened, a native `r-interactive` notebook is used.

### Route code to a session

- Selecting an Interactive session makes existing Run Selection/Line, source, and other R execution commands target it when `executionTarget` is `auto`. **Use Terminal for R Execution** restores terminal routing. Set `executionTarget` to `terminal` to keep terminal routing by default.
- With the default `executionTarget: auto`, running source code when no execution target is available opens **Run R code**. Choose **New R Interactive window**, **Create R terminal**, or a live persistent session (including discovered arf sessions). The captured code runs after the target is ready. Cancelling leaves the code and cursor unchanged. Rapid submissions share the chooser and terminal startup; multiline terminal submissions remain ordered. A stopped or disconnected Interactive target also opens this chooser. Explicit `terminal` mode retains terminal behavior; explicit `interactive` mode offers Interactive targets only.
- **Bind Document to Interactive Session** pins a source document to the selected session. Notebook cells and Interactive input are bound automatically. Switching tabs does not redirect an already-bound document's requests.
- The **Workspace** viewer follows the focused Interactive window or bound source document. Its header identifies the session and PID. Unbound source files keep the last selected session. Background results refresh their own session without changing the selected workspace.
- Workspace **View**, **Remove**, **Clear**, **Save**, and **Load** target the session displayed when the action starts, including across focus changes during a dialog. Object names containing spaces or quotes are supported. A stopped, restarting, or disconnected session displays its state in the viewer; detaching clears it. Expanded data viewers retain their original session.

### R execution and input

- Code runs in `.GlobalEnv`; visible results update `.Last.value`. Output is streamed during execution. Messages, warnings, errors, and traces are represented separately from ordinary console output. Errors show their message followed by the user calls, omitting the worker, arf transport, and condition-handler scaffolding. Saved R and Jupyter notebooks retain both the message and trace.
- Notebook console input and debugger prompts are currently unavailable: `readline()`, `scan()`, and `browser()` prompts cannot be answered from the Interactive window. Use an ordinary R terminal for code that needs console input. **Interrupt Interactive Session** signals the R process while preserving the environment when R handles the interrupt.
- R remains single-threaded. A native call that does not check interrupts may delay cancellation. Arbitrary environment inspection and table queries are not executed concurrently with user code; cached workspace information remains visible while R is busy.
- A rerun creates a new execution identity and history entry. Submissions with an existing identity are deduplicated. Reconnect never resubmits code automatically. Ambiguous dispatch failures block the queue until completion or process exit establishes what happened.
- A client control lease prevents two windows from submitting simultaneously. Other clients can observe retained output; **Take Control of Interactive Session** explicitly transfers control.

External terminal output observed through the arf console bridge is retained in terminal-origin history entries. When arf invokes R task callbacks, the completed command can also be recorded. Some arf evaluation paths omit those callbacks; their output is labeled as having unavailable source and is grouped into short output batches. This does not reconstruct exact terminal execution boundaries or provide a second live editor input surface. Arf may reject editor submissions while a terminal user is typing or R is otherwise occupied.

### Language features

- **Inputs and cells use the session’s runtime.** A native arf session supplies its R executable, working directory and reported library paths. A webR session uses a separate language worker that reads the same installed package versions and follows the console’s attachment order after each completed cell. This choice follows the session even when `r.lsp.runtime` selects a different runtime for source files. Running a source file or selection in an Interactive session preserves that editor’s workspace language server. `r.lsp.enabled` enables or disables both. [Language server runtime](./language-service.md#language-server-runtime)
- Native cell and input diagnostics lint the live text with lintr’s disk cache disabled. Blank Interactive prompts clear diagnostics and ignore late lint replies. Unsaved notebook cells use a pathless language-server URI so namespace linters can analyze the buffer without a corresponding file. Source-file language servers retain the user’s cache setting. Live completion and hover use the owning session when it supports object inspection.
- Custom `.lintr` linter lists in cells and inputs require the [pathless-document settings fix in `languageserver`](https://github.com/REditorSupport/languageserver/pull/782). `languageserver` 0.3.20 selects default linters for these documents, even when source files use your configured rules. Updating the extension alone does not fix that package behavior.
- Function hovers and parameter hints can use the owning session's cached function metadata, including while R is busy. After executing `fun1 <- function(x, y) x + y`, hovering over `fun1` shows its formals, and typing `fun1(` or `fun1(1, ` shows and highlights the corresponding parameter. Hints handle defaults, named arguments, `...`, nested expressions, and quoted names. Source-local definitions and package signatures from languageserver take priority. Session hints are a fallback for simple function names in source documents, notebook cells, and Interactive inputs; they do not evaluate code. Different sessions can define the same name with different signatures.

## Rich outputs

| Output | Behavior |
| --- | --- |
| Console, warnings, errors | Incremental output with per-execution limits and explicit truncation notices |
| Base/grid/ggplot graphics | jgd frames retained by the agent and rendered as scalable SVG; independent font metrics work without a connected editor |
| Incremental graphics | Recorded execution markers associate updates with their producing cell, including extensions of an existing plot |
| Plot controls | Compact icons with labels for opening and resizing; **Save…** opens a native VS Code format picker for SVG and PNG |
| Static fallback | Captured plots when jgd/systemfonts are unavailable or `plotBackend` is `standard` |
| Data frames and matrices | On-demand inline pages (20/50/100 rows), first/last and page jumps, sorting, column filters/reordering and Reset; an expanded data viewer remains available. Requests stay bound to their originating session |
| HTML widgets and HTML tags | Sandboxed browser output with copied local dependencies; dependencies remain after the R temporary source is gone |
| Explicit MIME | `sess::display(x, mime = "text/markdown")`, HTML, and text formats |
| Live applications | Forwarded loopback URLs opened in a viewer; applications such as Shiny still need their own running server and may occupy the R process |

### Plots

When one cell produces multiple plots, the output uses one paged plot viewer with **Previous plot**, **Plot n of m**, and **Next plot** controls. New plots appear on the latest page until you choose a page. Your choice is retained across output updates and reconnection. **Open**, **Save…**, and **Fit R device** act on the selected page; standard graphics images support Open and Save but have no live resize control. Pagination remains available in saved notebooks and after R stops or restarts. R notebook exports retain the gallery; Jupyter and HTML exports include every plot page.

### Tables

Table headings and values use the same alignment: numbers (including integer64 IDs) are right aligned and text is left aligned. **Text** switches a table to its ordinary R printout; **Table** switches back. The printout uses the object's class printer and the R print options at execution time, so data.table retains its type labels and tibble retains its usual compact printing. Switching does not execute R, and remains available while R is busy or stopped and in saved notebooks. Set `r.interactive.tableView` to `"text"` to use printed output by default, or `"table"` for the paged preview. Per-output choices override that default and survive reconnection. Explicit `print(x)` still produces normal console output.

Printed snapshots require a session started with this extension build; older output explains why Text is unavailable. Snapshots retain at most 256 KiB of printed text, with a truncation notice. If a custom printer fails, the rich table remains available and the Text tooltip explains the failure. Live table paging and the full data viewer still require the original R process.

In a native arf session, [jdv](./interactive-viewers.md#jdv) serves inline tables and lists when available. The inline table references the original R object and `View()` opens the Data Viewer panel. webR uses the built-in table and list viewers described below.

Data inspection does not initialize or advance R's random-number stream, so opening a table between `set.seed()` and a simulation or train/test split leaves the draws unchanged. Inline tables retain a snapshot of up to **1,000 rows**, reduced to fit **100,000 cells** for wide tables (at least one row). Row subsetting gives data.table snapshots independent columns without a full deep copy. Later `:=`, `setnames()`, and `setorder()` calls do not change those saved rows. Reference assignments remain quiet like the R console; evaluate `DT` or use `DT[, x := value][]` to display the result, or call `View()` / `sess::display()` explicitly.

The saved snapshot is **not a browsing limit**. The inline status initially shows **Saved preview** and the full row count; its tooltip and Text output identify the saved scope, for example **Snapshot: first 1,000 of 832,976,871 rows**. Moving beyond those rows automatically fetches a page from the uncopied original object and changes the status to **Live data**. Once browsing live data, navigation stays live until Reset. Later edits by reference can appear in these pages. The handle retains the original object; assigning a different object to the same variable does not retarget an old viewer.

- Use **First**, **Previous**, **Next**, **Last**, or enter a page number and press **Go** / Enter. Choose **20**, **50**, or **100 rows** per page. Only the current fetched page is kept in the renderer; paging does not accumulate the dataset in browser memory.
- Click a column heading to cycle ascending, descending, and original order. **Filters** offers operators appropriate to the R column type, including missing values, dates, booleans and exact integer64 values. Press **Apply** to run a filter; typing does not query R. Filters on different columns combine with AND, and each active filter has a remove button. Text comparisons are case-insensitive and use literal text.
- Drag column headings to reorder them. Reordering changes presentation locally and leaves R data unchanged.
- **Reset** restores the saved first page, 20 rows, original column order, and clears sorting, filters and unfinished filter text. It works locally after R stops and ignores outstanding replies. It does not interrupt an R operation already running; use the session's Interrupt control for that.

Sorting and filtering a large table use the **full dataset**, even from the saved preview. They can scan all rows and allocate query indices; plain paging does neither. Cached queries are reused while paging and invalidated after R execution. When starting a new live query, a changed column schema clears incompatible sorting/filtering. If columns change during ordinary live navigation, use Reset and browse beyond the preview again to refresh, or reopen **Data viewer**. The expanded viewer opens the same full object without copying it and is labelled **Full data**.

Inline page/query/order choices survive output updates in the current window, within a bounded cache of recently used tables. They are temporary: reloads and exports use the original saved output. The Text/Table preference is persisted separately. Live requests require the original R process; stopped or archived cells retain their available page and local Reset/Text/column controls. Sessions with the bounded-snapshot/full-data handles already support these editor-side controls after reloading VS Code. Older output without a full-data handle cannot dynamically expand a truncated snapshot.

Column-header tooltips show R classes and storage types. Actual `NA` and `NaN` values have muted italic labels and explanatory tooltips, distinct from the literal string `"NA"`. Small nested values use readable JSON instead of `[object Object]`; large or deeply nested list cells show their class and size. Text previews shorten strings beyond 1,000 characters with a truncation marker. This prevents a single nested dataset or long string from creating an enormous cell. Inspect the original object in R for its complete contents. Full-view filters use the original string, including text beyond the displayed prefix. Numeric labels continue to use R's formatting without changing the values used in calculations.

Full-table handles retain their original objects in R memory without an additional deep copy. Closing an expanded viewer or clearing completed cells does not release a handle that remains in the transcript. Distinct historical objects can therefore still retain substantial memory; use summaries or explicit `print(DT)` if you do not need a full-data handle. R's usual copy-on-modify rules still apply to later edits of shared ordinary data frames. The default Text view changes presentation only. The asset quota limits disk storage, not R heap usage.

### Widgets and output controls

jgd graphics and browser widgets have different interaction models: a static R plot can resize and export, while plotly/leaflet-style interaction comes from the widget's JavaScript. Arbitrary widget behavior that requires browser permissions or unavailable external network resources remains subject to the sandbox and server configuration.

Table paging uses arrow icons with tooltips and accessible names. **Data viewer**, **Open plot**, and **Fit R device** retain short labels alongside their icons. **Save…** opens VS Code's native format picker without changing the cell height or scroll position, followed by the file save dialog. PNG is offered after the image loads. The picker supports typing, arrow-key navigation, Enter to select, and Escape to cancel. Each output allows one pending picker, and replies to replaced or disposed outputs are ignored.

### Numeric formatting

Inline numeric columns use R's `format()` with the session's `digits`, `scipen`, and `OutDec` options. For example, at the default `digits = 7`, `1417.39130434783` displays as `1417.391`. Formatting applies to each requested page, including column-wide decimal places and scientific notation, and HTML reports retain the preview's labels. Hover over a rounded value to inspect the full received number. Raw numeric values remain unchanged for calculations and the expanded data viewer's sorting/filtering; integer64 IDs and numeric-looking text remain exact. This uses base R numeric formatting, rather than class-specific printers such as tibble's pillar display.

Already-running sessions and older saved outputs also get compact numeric display after updating the extension and reloading VS Code, using an approximation of R's default seven significant digits. Exact session-option formatting is available in new sessions using the updated bundled `sess`; existing R sessions can keep running. Previously recorded previews keep their original labels, while new page requests use the current session options.

## Persistence, storage, and export

The default registry is `$XDG_STATE_HOME/vscode-r/interactive` when `XDG_STATE_HOME` is a nonempty absolute path. Otherwise, new macOS installations use `~/Library/Application Support/vscode-r/interactive`, and Linux uses `~/.local/state/vscode-r/interactive`. An existing macOS registry at `~/.local/state/vscode-r/interactive` is reused so live sessions remain discoverable; it is never moved automatically. Windows always uses `%LOCALAPPDATA%\vscode-r\interactive`.

`r.interactive.storagePath` overrides the default. Use an absolute, writable path, and reload VS Code after changing it. Keep this directory on private, reliable storage on the R host. With Remote SSH, the path and environment belong to the remote host.

If session creation reports `EACCES`, the storage directory or an ancestor is not writable by the R host's user. For example, a root-owned `~/.local` can prevent creating the Linux-style path on macOS. New macOS installations use Application Support to avoid this problem. For a custom path, choose a writable directory using `r.interactive.storagePath` and reload. Changing this setting selects a different registry; it does not migrate existing sessions. Reuse the original setting to reconnect to sessions stored there.

Each session stores a manifest, immutable assets, and one journal directory per process generation. Private Unix sockets and credentials live in a mode-0700 runtime directory. The extension discovers existing agents after a reload and reconstructs the recent transcript. Asset URLs are regenerated through VS Code's remote forwarding support.

With `r.interactive.restore` enabled (the default), saved sessions reconnect when you open an R workspace, display a saved R Interactive tab, or use an R command. In an unrelated workspace with no visible R tab, reconnection waits until you use R. Native Interactive tabs are matched by their saved URI, since VS Code does not retain their notebook metadata across reload. This restores the existing views without opening duplicate empty tabs. A failed reconnect preserves the saved association for a later retry. Sessions remain discoverable through **R: Open Interactive Session** from another workspace or when automatic restoration is disabled. Closing a view or choosing **Disconnect** removes its automatic-restoration entry while leaving R alive.

Admission and completion records are flushed to disk. Ordinary output is buffered by the OS, so a machine crash can lose recent output. The execution ledger prevents automatic duplicate evaluation; it does not make arbitrary R code transactional. If the agent dies during a request, the outcome can remain unknown. R process death loses in-memory objects even when its transcript survives.

**Detach** and closing a notebook leave R running. **Stop** terminates R and its graphics worker; the agent serves the open retained transcript until its final client disconnects. **Restart** creates a new process generation and environment in the same window. Restart boundaries and prior generations are restored from their journals when reconnecting, with the existing replay limits applied to each generation. History search includes all admitted commands across these generations, and exports include their retained output and restart boundaries. Old plot previews, saved widgets, and plot exports remain available; old table paging and R-device resizing are disabled because their live handles belonged to the previous process. Run the code again to create live output in the new process. Session restoration remembers open connections, not deliberately detached tabs.

### Export history

**Export Interactive History** supports:

- `.R`: execution history as a script;
- `.rnb`: code, execution metadata, retained output, and static plot fallbacks;
- `.ipynb`: standard Jupyter cells with portable MIME output and an R kernelspec;
- `.html`: an HTML report with a neighboring `.assets` directory containing plots and widget dependencies. Keep the two together.

Choose the format first, then choose the destination in the save dialog. This also avoids macOS appending the wrong extension when several save filters are supplied. History and plot exports suggest names based on the session and default to its working directory. Expanded output tabs are named **Plot: session** or **Viewer: session** to distinguish them from the Interactive window.

A saved `.rnb` contains no agent authentication token or forwarded asset URL. Table previews and static plot fallbacks can be read offline. Full interactive widgets and live table handles require reconnection to the originating session; use HTML export when sharing self-contained widget dependencies. IPYNB export retains standard MIME fallbacks; live session handles remain specific to R Interactive.

Saved output disables controls that need an agent and explains how to reconnect. PNG export waits for the plot image to finish loading. Late plot updates preserve the cell's identity and any unsubmitted code edits. Fit R device works while plain R is idle and keeps historical plots associated with their original cells.

### Updating the extension

Existing agents keep running with the code and R bridge loaded when they started. Reloading VS Code updates editor behavior but does not update those agents. Features that require newer agent capabilities need a new or restarted session. Start a new session to use those features while preserving old work, or explicitly restart a managed session when its in-memory objects are no longer needed. Restart prepares and loads the current private R runtime. History search falls back to the restored transcript on older agents. Renaming updates the session list, status bar, and kernel label; an already-open native tab may retain its original title until reopened.

### Retention limits

Retention limits are configured in MiB (1 MiB = 1,048,576 bytes):

```json
{
  "r.interactive.maxAssetSizeMiB": 1024,
  "r.interactive.maxJournalSizeMiB": 128,
  "r.interactive.maxOutputSizeMiB": 4
}
```

These defaults allow **1 GiB of assets per session**, approximately 128 MiB of output journal per R generation, and 4 MiB of console text per execution. Fractional MiB values are supported and converted to whole bytes. Asset usage counts stored bytes after compression where supported. Output and journal setting changes apply to new or restarted sessions. The asset limit also updates connected sessions controlled by this window without restarting R.

These limits do not cap total session storage: earlier R generations and execution records (including submitted code) remain separately retained. Journal rotation removes old output in roughly 4 MiB segments. Reopening a window restores about 3 MiB of recent execution data per R generation, independently of these retention limits, so a retained execution's full output may not fit in the restored window. Truncation is explicit; admission records remain for deduplication.

Plot storage follows this lifecycle:

- Incremental jgd drawing updates are combined over 200 ms, and pending updates for an execution are flushed when it finishes. The agent saves SVG snapshots; it keeps jgd's drawing operations in memory for live plot handling instead of also saving redundant JSON frame files.
- Generated SVG/JSON assets of at least 4 KiB use gzip when it reduces their size. Identical content is deduplicated. Display and export decode transparently; exported SVG/JSON files remain ordinary files. Existing uncompressed assets remain readable. HTML dependencies retain their original encoding and directory structure.
- Automatic cleanup starts when a write would exceed 80% of the quota. It removes superseded snapshots and unreferenced generated assets. The latest display version in every retained journal generation is protected, including all dependencies of retained HTML widgets. When journal rotation removes an output's last reference, its assets become eligible for cleanup. A corrupt or unreadable journal prevents cleanup.
- **R: Clean Up Interactive Assets**, also in the session context menu, runs cleanup immediately and reports reclaimed space and current usage. Clearing cells only hides them; it does not erase durable history or make their final plots eligible for cleanup.
- The hard limit still applies when all remaining assets are referenced. A failed plot retention is reported once per execution, and R keeps running. Increasing `r.interactive.maxAssetSizeMiB` updates connected sessions that support asset management and that this window controls, without restarting R. Lowering it below protected output size is rejected.

Cleanup preserves distinct historical plots. Compression savings depend on the output, so plot count alone cannot predict storage use. To release all storage for unused work, export it and remove that **stopped** session's storage directory. Do not delete live session storage.

## Known limitations

- Persistence does not checkpoint R memory. An R crash, process termination, host reboot, or server logout policy can still end a session.
- Native Interactive input drafts are not guaranteed to survive a full application exit. Save unfinished code in a source file before quitting.
- VS Code's accessibility announcements can expose the selected custom MIME payload as JSON. The public renderer/controller API does not provide separate announcement text.
- Widget frames use a fixed height, and an already-open native Interactive tab can retain its original title after renaming the session.
- Local lifecycle tests and Linux tmux CI do not establish behavior for every Remote SSH connection or server-specific systemd/logout policy. Validate those on the intended host.

## Contributing

The [architecture and backend contract](https://github.com/REditorSupport/vscode-R/blob/main/src/interactive/README.md), [test instructions](https://github.com/REditorSupport/vscode-R/blob/main/CONTRIBUTING.md#testing-r-interactive), and [analysis fixtures](https://github.com/REditorSupport/vscode-R/blob/main/src/test/examples/README.md) live with the source.

## VS Code for the Web

In a trusted browser workspace, **R: New Interactive Session** opens a notebook backed by webR. Use **Run Selection**, **Run Source**, or **Run Current Chunk** from an R or R Markdown editor. Each notebook has its own R environment. Text, warnings, errors, and PNG plots appear below the corresponding cell. Evaluating a data frame or a plain list, or calling `View()` on it, shows an inline preview. Use the arrows for table pages or expand a list entry to inspect its children. **Data viewer** and **List viewer** open a larger view of the same session object. HTML widgets such as `plotly::ggplotly(p)` include their JavaScript dependencies and render in an isolated interactive frame. The first run downloads the pinned webR runtime. Install session packages with `install.packages("ggplot2")` and load them with `library(ggplot2)`. The repository must supply compatible WebAssembly binaries.

Use **R: Import Files into webR…** to copy scripts and data from the workspace into the session. Paths relative to their workspace folder are retained, so importing `helpers/fit.R` and `data/measurements.csv` allows `source("helpers/fit.R")` and `read.csv("data/measurements.csv")` in the notebook. In a multi-root workspace the folder name prefixes each imported path. Files created by R live in the session directory. **R: Export File from webR…** copies a selected result to a writable destination. Virtual workspaces backed by a read-only provider can still supply input files.

Save an Interactive notebook as an `.rnb` file to keep its cells and outputs. Its live R objects and imported files belong to the browser worker and are released when the notebook closes, the page reloads, or the session restarts. On a cross-origin isolated host, **R: Interrupt Interactive Session** keeps the R environment. Console prompts such as `readline()` use the notebook input dialog. The PostMessage channel has limited input support and offers to restart the worker when interrupting a calculation.

Browser Interactive cells use a separate webR language worker even when the workspace language-server setting is `native`. The worker can answer requests while code is running, and package completions use its own package library. [Browser language features](./language-service.md#vs-code-for-the-web)
