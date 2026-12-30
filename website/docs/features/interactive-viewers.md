# Interactive viewers

With R session watcher enabled, multiple types of viewers are supported to
display tabular data, graphics, [htmlwidgets](http://www.htmlwidgets.org/) and
[shiny](https://shiny.rstudio.com/) apps.

## Data viewer

::: info Changed in vscode-R 3.6.0
From vscode-R 3.6.0, the data viewer is provided by jdv. The built-in table and
list viewers of earlier versions have been removed. Without jdv, `View()` is R's
own function.
:::

When jdv is available, `View()` will open a tab to view the object.

| Object type | Viewer |
| --- | --- |
| `data.frame` or `matrix` | table viewer |
| [Apache Arrow](https://arrow.apache.org/docs/r/) tables, batches, readers, datasets, and dplyr queries | forward-only table viewer |
| Polars DataFrame, Series, or LazyFrame | forward-only table viewer |
| nanoarrow array stream | forward-only table viewer |
| functions, symbols, formulas, and calls such as `quote(x + 1)` | read-only editor |
| other R objects, including lists | tree viewer |

### jdv

::: info New in vscode-R 3.6.0
The jdv data viewer and its preparation at session startup are new in vscode-R 3.6.0.
:::

The [jdv](https://cran.r-project.org/package=jdv) package can serve `View()` for
data frames, matrices, lists, functions and Arrow data. vscode-R checks for a
compatible copy (0.1.2 or later) when it starts or attaches a terminal
session, starts R Interactive, or explicitly adopts an existing arf session. If it needs to install
jdv, it asks during setup and installs into a vscode-R-managed library. User and
project libraries are left alone. A source build may need system build tools.

If jdv is unavailable, vscode-R leaves the session’s existing `View()` function in place.
Workspace viewer actions explain why the VS Code viewer is unavailable.
vscode-R does not ask again during `View()` or when reconnecting to an
Interactive session. If an incompatible jdv is already loaded, restart R
before using a newer copy.

R Interactive installs jdv in a separate R process that inherits the vscode-R
extension host's environment. Proxy and certificate settings made only in the
R session through `.Renviron` or `.Rprofile` do not reach the installer. Set
the required environment variables for the extension host, or let vscode-R
install jdv from an R terminal that can reach your repository, using the same R
version and platform, then restart R Interactive.

When arf asks you to approve code sent to it, R Interactive's jdv check needs
approval in the arf terminal within a minute; without it, vscode-R skips the
offer. Starting the session may then ask for approval again. A jdv that takes
too long to load can make R Interactive fail to start; restart it after
removing or updating that copy.

jdv reads the pages, sorts and filters in R.

- Filters offer the operators that jdv defines for each column type.
- Arrow tables, record batches, readers, datasets, and dplyr queries, as well as
  Polars DataFrames, Series, and LazyFrames, open as forward-only streams.
  These views cannot be sorted or filtered. They stay attached to the stream
  they opened: assigning a new value to the variable does not update them, and
  they have no **Follow** button. Arrow and Polars objects stream directly from
  their packages. Only nanoarrow array streams require nanoarrow.
- On R >= 4.6, `View(df)` follows the variable `df`: assigning a new value to it
  updates the open view. **View** on a top-level Workspace item follows its
  variable in the same way; nested items, forward-only streams, and objects
  shown in a read-only editor do not. Turn
  this off with `options(sess.dataviewer.track = FALSE)` in R, or for R
  terminals with `r.session.viewers.trackVariables`; the R option takes
  precedence. **Follow** in the viewer toolbar pauses and resumes following; it
  appears only on views that follow a variable.
- Workspace **View** opens the item without typing code into the R console, so
  a `View()` function that you define yourself is not called. While an R
  terminal is busy, it reports that R did not respond; the item may still open
  when R finishes its current work.

### Table viewer

The viewer loads rows on demand as you scroll and applies column filters and
sorting in R across the full table. To page through the rows instead, set
[`r.session.data.pageSize`](../configuration/extension-settings.md#data-viewer-settings)
to a positive number.

- **Columns** searches column names, shows or hides matching columns, and pins
  columns to either edge. Drag entries to reorder them. Row names stay pinned on
  the left.
- **Filters** shows filter inputs below the headers. Press Enter to apply text
  and number filters; use the filter button for ranges, missing values, or
  combined conditions. **Clear filters** removes every column filter, including
  filters on hidden columns. The toolbar shows the matching and total row
  counts.
- Columns fit the available width by default and adapt when the viewer is
  resized. **Size to content** sizes the currently displayed cells, up to 480
  pixels, and keeps those widths; **Fit width** switches back to filling the
  viewer. Manually resized columns retain their widths while the remaining
  flexible columns share the space.
- Hover over a clipped cell or move to it with the arrow keys to see its full
  value. Hover over a column header or focus it with the keyboard to inspect
  the column type. Press Escape to dismiss the tooltip.
- Repeated `View()` calls for the same object refresh the existing tab and
  retain the viewer's sizing mode, column layout, sorting, and filters when the
  column names, order, and types are unchanged. With pagination enabled, they
  also retain the page size. Refreshed data starts at the top. **Reset view**
  restores fit-width sizing, the default layout, filters, sorting, and
  configured page size.

### List viewer

The list viewer supports collapsing nodes.

### Read-only editor

Functions and methods, as well as symbols, formulas, and calls such as
`quote(x + 1)`, open in a read-only editor. The editor shows R source when available
and plain text otherwise. Each tab keeps the value shown when you opened it:
reassigning the variable leaves the tab unchanged, even when variable tracking
is enabled. Open the object again to see its new value in a separate tab.

## Plot viewer

The plot viewer supports jgd, httpgd, and a responsive standard SVG/PNG backend.
For more details, go to
[Plot viewer](./plot-viewer.md).

<img width="1267" alt="plot-viewer" src="https://user-images.githubusercontent.com/4662568/122425511-1eaa1480-cfc2-11eb-9d60-f7daab13c1f6.png">

## Webpage viewer

In R, an htmlwidget is written in HTML and can be presented in a web browser.
For example, the following image demonstrates an interactive graphics created by
[plotly](https://plotly.com/r/):

<img width="1266" alt="webpage-viewer" src="https://user-images.githubusercontent.com/4662568/122426000-7ba5ca80-cfc2-11eb-992b-5e467bc828cc.png">

## Browser viewer

Interactive shiny apps can be displayed in VS Code. The following is an example
created by

```r
shiny::runExample("01_hello")
```

<img width="1268" alt="browser-viewer" src="https://user-images.githubusercontent.com/4662568/122426137-9415e500-cfc2-11eb-82f4-c74ce52cef13.png">

For security reasons, the VS Code WebView has security limitations on its
capability of accessing external resources over a network. For more details,
visit
[WebView API](https://code.visualstudio.com/api/extension-guides/webview#security).

If you encounter a problem loading a webpage in a browser viewer, you may try
viewing the web page in an external web browser.

## Help viewer

The web pages in R documentation can be viewed in the help viewer. Syntax
highlighting and link navigation are supported.

Help viewer could be revealed via `?symbol` in R terminal, or from the
[Help pages viewer](./sidebar.md#help-pages-viewer)
in the
[sidebar](./sidebar.md),
or via command `R: Open help for selection` in either command palette or context
menu in the editor.

<img width="1268" alt="help-viewer" src="https://user-images.githubusercontent.com/4662568/122426765-18686800-cfc3-11eb-9e28-a9a7cf1eaa95.png">
