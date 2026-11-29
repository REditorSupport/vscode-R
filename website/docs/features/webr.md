# webR capabilities

::: warning Experimental
vscode-R’s webR integration is experimental on desktop and in VS Code for the Web.
Its implementation and behavior may change substantially between releases.
:::

webR runs R in a WebAssembly worker and uses packages built for that runtime.
In a trusted desktop or Remote workspace, choose **webR** when creating an
[R Interactive](./r-interactive.md) session. In browser-only VS Code, the R
Interactive notebook runs in the page. webR itself needs no native R or arf executable. A browser connected to a Codespace or
remote VS Code Server can also use the workspace extension and native tools
installed on that server.

## Editor and execution

| Feature | Desktop or Remote with webR | Browser-only VS Code |
| --- | --- | --- |
| Source editing | R syntax, snippets, New R Document, Run Source, Run Selection/Line and Retain Cursor. | The same commands work with open buffers, including virtual repository files. |
| Selection commands | View, Head, Transposed Head, Names, Length and Number of Rows use the selection or the word at the cursor. Run from Beginning to Line and Run from Line to End include the current line. | The same commands target the Interactive notebook. Custom keybindings can run R code or substitute the selected text for `$$` with `r.runCommandWithSelectionOrWord`. |
| R Markdown | Navigate, select and run R chunks, including the previous, next, above, below and all-chunks commands. | Chunk navigation, execution and CodeLens are available. The notebook records the submitted code. |
| Language features | `r.lsp.runtime` selects the workspace language server. Interactive inputs and cells use their session's runtime. | Open R and R Markdown buffers support completion, hover, signatures, Outline, folding, highlights, semantic tokens, definitions, references and rename. Cross-file searches cover open buffers in the same workspace. |
| Packages, formatting and diagnostics | Use `install.packages()` with a Wasm binary repository. Interactive inputs, cells and worker-local session files use package information from their owning session; ordinary source files follow workspace language-server policy. | The same package build requirement applies. When files are available to the language worker, it can complete installed namespaces and resolve attached package symbols. It supports syntax diagnostics, an in-process lintr spacing rule and full-document styler formatting. |
| Printed and graphical output | stdout, stderr, errors, warnings, static PNG plots and interactive HTML widgets appear in the transcript. | The same outputs appear in notebook cells. HTML widgets run in an isolated frame. For example, a Plotly chart supports hover and zoom. |
| Object viewers | Evaluate a data frame or list for an inline preview, or call `View(x)` to open the full viewer. Tables scroll continuously by default. Set `r.session.data.pageSize` to a positive number for pages. | The same table and list controls are available. Sorting, filtering and nested navigation use jdv handles in the running webR session. |
| Interruption and input | Interrupt a running calculation and keep its objects. `readline()` can request an answer in the editor. | The shared-memory channel supports interruption and nested input. On the PostMessage fallback, Interrupt offers to restart the worker, clearing live state. |

## Files and session lifetime

### Portable webR projects

Use **R: New webR Project…** to create a `.webrproj` file. To reopen one, use
**File → Open File…** or **R: Open webR Project…**. VS Code opens the project as
an Explorer workspace and starts its webR Interactive session once the workspace
is trusted. With Workspace Trust enabled, opening a bundle from outside a trusted
workspace asks whether you trust its authors before its workspace settings take
effect. Reopening on the same R host can reconnect to the existing session.
If VS Code first displays a binary editor, choose **Reopen Editor With… → webR Project**.
The virtual-workspace indicator shows the bundle filename, for example
`Sales Report.webrproj`. Hover over a shortened label to see its full name.
In a Remote SSH window, VS Code uses that indicator for the SSH connection.

Create `fit.R` in Explorer, save it, then run `source("fit.R")` in Interactive.
The R working directory is `/project`. For example,
`write.csv(mtcars, "cars.csv", row.names = FALSE)` adds `cars.csv` to the
project. Editor saves and R file changes from completed cells go back into the
bundle. On desktop the session agent can finish a cell and save its files after
VS Code closes. In the browser, wait for the cell to finish before closing the tab.

**Terminal → New Terminal** uses the **webR Project Terminal** profile, starting
in `/project`. Browser-only VS Code opens a profile picker from this menu;
select **webR Project Terminal** or use **R: Open webR Project Terminal** directly.
On VS Code 1.101, the first terminal in a fresh profile can open the host shell
while VS Code discovers contributed profiles. **R: Open webR Project Terminal**
opens the filesystem terminal directly in that case.
Use `ls` to see the same files as Explorer. For example, after
`writeLines("ready", "/tmp/status.txt")` in R Interactive, `cat /tmp/status.txt`
prints `ready` in the terminal. `cp /tmp/status.txt /project/status.txt` saves a
copy in the bundle. Type `help` for the available filesystem commands. Use
R Interactive for R expressions and select a host shell from the terminal
profile dropdown for programs such as Git or Bash.

vscode-R keeps the terminal default in its local VS Code workspace file. If
you already had the project open with an older build, reopen the `.webrproj`
file to use the new label and terminal default. In a custom multi-root
workspace, choose **R: Open webR Project Terminal** for a particular project.

To move a project, copy the saved `.webrproj` file. Its version-one ZIP format
has a `manifest.json` containing `{"format":1}` and a `files/` directory with
the project contents. To carry an R object with the project, save it explicitly,
for example with `saveRDS(model, "model.rds")`, then load it with `readRDS()` in
the next session. The R heap, worker-local package library, and files under
`/tmp` or `/home/web_user` belong to the running session.

On desktop and Remote SSH, save the bundle on the R host. In browser-only VS Code,
choose a backing filesystem that the browser can reopen and write. A read-only
repository can supply a project to inspect. Saving requires a writable copy and
a browser with Web Locks. If another program replaces the bundle, vscode-R reports
the conflict and preserves the other version. On desktop the error identifies
the working directory where you can recover changes. In the browser, export the
R copy or use **Save As…** for an unsaved editor before reloading the window.

Projects support ordinary files and directories with portable names, up to
10,000 entries, 64 MiB per file, and 128 MiB of uncompressed file data.

### Session files

- **Desktop and Remote.** The session's initial `/project` directory mounts the selected host project. R can source a helper or write a CSV there directly. **Open webR Session File…** opens project files in the host workspace. Worker-local files such as those in `/tmp` use the owning session and generation. Closing and reconnecting to a supervised session retains its objects and files. Stop or restart ends that runtime.
- **Browser.** The session starts in `/workspace`. **Import Files into webR…** copies selected workspace files into that directory. **Export File from webR…** copies a result to a writable workspace destination. Use **Open webR Session File…** in Session Actions or the session tree to edit a live worker file. Its source commands target the owning notebook. Closing the notebook, reloading the page, or restarting ends access to that generation.
- **History.** Desktop sessions have a durable journal and asset store, session naming and binding, queued-cell cancellation, history search, plot browsing, export and cleanup commands. Browser notebooks support New, Open, Manage, Interrupt, Restart, Stop and Stop All. Save an `.rnb` notebook to retain cells and outputs across reloads. Reopening creates a fresh R environment.

## Settings and native tools

| Command or setting family | Scope |
| --- | --- |
| Language service and editor preferences | `r.lsp.enabled`, `r.lsp.runtime`, `r.lsp.diagnostics`, `r.removeLeadingComments` and R Markdown CodeLens settings apply to their corresponding browser features. A browser workspace set to `native` leaves its ordinary source editors without an R server. Bound webR notebook cells and session files still use webR while language features are enabled. Native launch arguments, locale, stdio, package-install prompts, renv library paths and desktop multi-server settings apply to their respective desktop workflows. |
| Interactive management and output | Desktop uses `r.interactive.executionTarget`, supervision, Node path, storage, restore, table presentation, history, journal and asset settings. `r.interactive.arfPath` and native graphics-backend selection apply to arf. Browser limits console output with `r.interactive.maxOutputSizeMiB`. The browser observes `r.session.viewers.viewColumn.view = "Disable"` when R requests a viewer. Native plot-device and terminal timing settings do not control the Wasm plot or console. |
| Terminal, Workspace Viewer and RStudio integration | **Create R Terminal**, external session attachment, arf adoption, the workspace object tree and tracking changes to variables opened from that tree, object removal, save/load workspace, RStudio addins and VS Code debugger integration require the corresponding native runtime or tools. Executable and console paths, console arguments and send delay, bracketed paste, source encoding/echo/focus, workspace watching, workspace sidebar options and RStudio API emulation configure those workflows. |
| Help, plots and web apps | Session help such as `?mean` and `file.show()` can open a read-only text snapshot. The native Help Pages tree (search, navigation, favorites, example execution, and package management), its styling and cache settings, jgd/httpgd Plot Viewer (device history, resize, export and style), HTML Viewer history, webview find, and local Shiny/browser commands use the desktop integration. |
| Rendering, package development and project setup | R Markdown templates, knitting/render previews, Pandoc/Quarto, VS Code R tasks, devtools build/check/test/install/document, C/C++ configuration, gitignore and lintr setup commands are desktop workflows. Host-file-path keybindings such as `r.runCommandWithEditorPath` require a path the chosen R runtime can read. |

The browser integration tests exercise source and selection commands, chunk
execution, file import/export, table and list output, Plotly widgets, open-file
navigation and notebook reopening. See the [language service](./language-service.md),
[Interactive viewers](./interactive-viewers.md), and [keyboard shortcuts](../configuration/keyboard-shortcuts.md)
for usage examples.
