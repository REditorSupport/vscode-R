# Automatic metadata stays structural; explicit completion may inspect class methods.
local({
  env <- sess:::.sess_env
  previous_snapshot <- env$workspace_snapshot
  previous_revision <- env$workspace_revision
  symbols <- c(
    "workspace_refresh_custom",
    "workspace_refresh_frame",
    "workspace_refresh_env",
    "workspace_refresh_active",
    ".DollarNames.workspace_refresh_expensive",
    "length.workspace_refresh_expensive",
    "dim.workspace_refresh_expensive",
    "workspace_refresh_unknown",
    "workspace_refresh_large",
    "workspace_refresh_active_method",
    "length.workspace_refresh_active_method",
    "length.workspace_refresh_delayed_method"
  )
  previous <- mget(intersect(symbols, ls(.GlobalEnv, all.names = TRUE)), .GlobalEnv)
  on.exit({
    if (exists("workspace_refresh_active", .GlobalEnv, inherits = FALSE)) {
      rm(list = "workspace_refresh_active", envir = .GlobalEnv)
    }
    rm(list = intersect(symbols, ls(.GlobalEnv, all.names = TRUE)), envir = .GlobalEnv)
    list2env(previous, envir = .GlobalEnv)
    env$workspace_snapshot <- previous_snapshot
    env$workspace_revision <- previous_revision
  })
  inspected <- 0L
  expensive <- function(...) {
    inspected <<- inspected + 1L
    stop("automatic metadata invoked a user method")
  }
  for (method in symbols[5:7]) {
    assign(method, expensive, .GlobalEnv)
  }
  assign(
    symbols[[1L]],
    structure(list(a = 1L, b = 2L), class = "workspace_refresh_expensive"),
    .GlobalEnv
  )
  assign(symbols[[2L]], data.frame(a = 1:3, b = letters[1:3]), .GlobalEnv)
  reference <- new.env(parent = emptyenv())
  reference$a <- 1L
  assign(symbols[[3L]], reference, .GlobalEnv)
  makeActiveBinding(symbols[[4L]], expensive, .GlobalEnv)

  snapshot <- sess:::get_workspace_data()
  expect_identical(inspected, 0L)
  expect_identical(snapshot$globalenv[[symbols[[1L]]]]$names, c("a", "b"))
  expect_identical(snapshot$globalenv[[symbols[[1L]]]]$length, 2L)
  expect_equal(snapshot$globalenv[[symbols[[2L]]]]$dim, c(3L, 2L))
  expect_identical(snapshot$globalenv[[symbols[[2L]]]]$names, c("a", "b"))
  expect_identical(snapshot$globalenv[[symbols[[4L]]]]$type, "active_binding")
  expect_identical(
    sess:::get_workspace_data(snapshot$revision),
    list(revision = snapshot$revision, unchanged = TRUE)
  )

  # Metadata is recomputed, rather than caching by address or task callback count.
  reference$b <- 2L
  changed <- sess:::get_workspace_data(snapshot$revision)
  expect_true(changed$revision > snapshot$revision)
  expect_identical(changed$globalenv[[symbols[[3L]]]]$length, 2L)
  expect_null(changed$unchanged)
  frame <- get(symbols[[2L]], .GlobalEnv)
  frame$c <- TRUE
  assign(symbols[[2L]], frame, .GlobalEnv)
  renamed <- sess:::get_workspace_data(changed$revision)
  expect_identical(renamed$globalenv[[symbols[[2L]]]]$names, c("a", "b", "c"))
  expect_true(renamed$revision > changed$revision)

  assign(symbols[[8L]], structure(1:3, class = "workspace_refresh_expensive"), .GlobalEnv)
  unknown <- sess:::get_workspace_data()$globalenv[[symbols[[8L]]]]
  expect_null(unknown$length)
  expect_identical(unknown$str, "workspace_refresh_expensive")
  expect_identical(inspected, 0L)

  # Method detection must not force active bindings or promised methods either.
  makeActiveBinding("length.workspace_refresh_active_method", expensive, .GlobalEnv)
  assign(
    "workspace_refresh_active_method",
    structure(1:3, class = "workspace_refresh_active_method"),
    .GlobalEnv
  )
  active_method <- sess:::get_workspace_data()$globalenv$workspace_refresh_active_method
  expect_null(active_method$length)
  expect_identical(inspected, 0L)
  delayedAssign(
    "length.workspace_refresh_delayed_method",
    {
      expensive()
    },
    assign.env = .GlobalEnv
  )
  expect_null(sess:::workspace_length(structure(1:3, class = "workspace_refresh_delayed_method")))
  expect_identical(inspected, 0L)
  rm(list = "length.workspace_refresh_delayed_method", envir = .GlobalEnv)

  registry <- get(".__S3MethodsTable__.", envir = .BaseNamespaceEnv, inherits = FALSE)
  registered_name <- "length.workspace_refresh_registered_method"
  previous_method <- get0(registered_name, envir = registry, inherits = FALSE)
  on.exit(
    {
      if (is.null(previous_method)) {
        rm(list = registered_name, envir = registry)
      } else {
        assign(registered_name, previous_method, envir = registry)
      }
    },
    add = TRUE
  )
  registerS3method(
    "length",
    "workspace_refresh_registered_method",
    expensive,
    envir = .BaseNamespaceEnv
  )
  registered <- structure(1:3, class = "workspace_refresh_registered_method")
  expect_null(sess:::workspace_length(registered))
  rm(list = registered_name, envir = registry)
  makeActiveBinding(registered_name, expensive, registry)
  expect_null(sess:::workspace_length(registered))
  expect_identical(inspected, 0L)

  # Stripping a large classed vector's attributes must not copy its payload.
  assign(symbols[[9L]], structure(rep(1, 1000000L), class = "workspace_refresh_vector"), .GlobalEnv)
  if (isTRUE(capabilities("profmem"))) {
    profile <- tempfile()
    on.exit(unlink(profile), add = TRUE)
    Rprofmem(profile, threshold = 4000000L)
    large <- sess:::get_workspace_data()$globalenv[[symbols[[9L]]]]
    Rprofmem(NULL)
    allocations <- readLines(profile, warn = FALSE)
    expect_false(any(grepl("^[0-9]+", allocations)))
    expect_identical(large$length, 1000000L)
  }

  if (requireNamespace("data.table", quietly = TRUE)) {
    table <- data.table::data.table(a = 1L)
    assign(symbols[[2L]], table, .GlobalEnv)
    before <- sess:::get_workspace_data()
    data.table::setnames(table, "b")
    after <- sess:::get_workspace_data(before$revision)
    expect_true(after$revision > before$revision)
    expect_identical(after$globalenv[[symbols[[2L]]]]$names, "b")
  }
})

# R attaches utils after the profile that starts sess runs, so the workspace
# handler must not rely on utils being on the search path.
local({
  code <- paste(
    'stopifnot(!"package:utils" %in% search());',
    "x <- list(a = 1);",
    "cat(sess:::get_workspace_data()$globalenv$x$names)"
  )
  result <- processx::run(
    file.path(R.home("bin"), "Rscript"),
    c("--vanilla", "--default-packages=NULL", "-e", code),
    env = c("current", R_LIBS = paste(.libPaths(), collapse = .Platform$path.sep)),
    error_on_status = FALSE
  )
  expect_identical(result$status, 0L, info = result$stderr)
  expect_identical(result$stdout, "a")
})

# Tables of other packages are described from metadata they already hold:
# never the rows of a dataset or a query, and nothing of a lazy frame.
local({
  calls <- character()
  call <- function(name) {
    calls <<- c(calls, name)
  }
  # The package methods are registered, as a package registers them.
  methods <- list(
    dim.ArrowTabular = function(x) c(150L, 5L),
    dim.RecordBatchReader = function(x) c(NA, 2L),
    dim.Dataset = function(x) {
      call("dim.Dataset")
      stop("counting rows scans the dataset")
    },
    names.Dataset = function(x) {
      call("names.Dataset")
      c("a", "b", "c")
    },
    length.polars_series = function(x) 3L,
    dim.polars_lazy_frame = function(x) {
      call("dim.polars_lazy_frame")
      stop("resolving the schema reads the file")
    },
    names.polars_lazy_frame = function(x) {
      call("names.polars_lazy_frame")
      stop("resolving the schema reads the file")
    },
    dim.polars_data_frame = function(x) c(2^53, 1)
  )
  registry <- get(".__S3MethodsTable__.", envir = .BaseNamespaceEnv, inherits = FALSE)
  previous <- mget(intersect(names(methods), ls(registry, all.names = TRUE)), registry)
  list2env(methods, registry)
  user_methods <- c("dim.Table", "$.Table")
  previous_user <- mget(intersect(user_methods, ls(.GlobalEnv, all.names = TRUE)), .GlobalEnv)
  on.exit({
    rm(list = names(methods), envir = registry)
    list2env(previous, envir = registry)
    rm(list = intersect(user_methods, ls(.GlobalEnv, all.names = TRUE)), envir = .GlobalEnv)
    list2env(previous_user, envir = .GlobalEnv)
  })
  fake <- function(classes) {
    object <- new.env(parent = emptyenv())
    class(object) <- c(classes, "R6")
    object
  }
  # Only the package that owns the class counts as loaded.
  describe <- function(object, package) {
    sess:::workspace_foreign_str(object, function(name) identical(name, package))
  }
  table <- fake(c("Table", "ArrowTabular", "ArrowObject"))

  expect_identical(describe(table, "arrow"), "Table: 150 x 5")
  expect_identical(
    describe(fake(c("RecordBatchReader", "ArrowObject")), "arrow"),
    "RecordBatchReader: ? x 2"
  )
  expect_identical(
    describe(fake(c("FileSystemDataset", "Dataset", "ArrowObject")), "arrow"),
    "FileSystemDataset: ? x 3"
  )
  expect_identical(calls, "names.Dataset")
  calls <- character()
  expect_identical(describe(fake("polars_series"), "polars"), "polars_series, length 3")
  expect_identical(describe(fake("polars_lazy_frame"), "polars"), "polars_lazy_frame")
  # Counts that are not non-negative whole numbers held exactly leave the class alone.
  expect_identical(describe(fake("polars_data_frame"), "polars"), "polars_data_frame")
  # A subclass defined elsewhere may replace the package method, so it is not read.
  expect_null(describe(fake(c("my_table", "Table", "ArrowTabular", "ArrowObject")), "arrow"))
  # An unrelated class with the name of an Arrow class is not an Arrow object.
  expect_null(describe(fake("Dataset"), "arrow"))
  expect_null(describe(fake("Table"), "arrow"))
  expect_null(describe(data.frame(a = 1), "arrow"))
  expect_null(describe(new.env(), "arrow"))
  # Without the package loaded, nothing is recognized.
  expect_null(describe(table, "polars"))
  expect_null(describe(fake("polars_lazy_frame"), "arrow"))
  expect_identical(calls, character())

  # A method bound in the global environment is not called, and an active
  # binding of that name is not forced by the method lookup, on repeated calls.
  assign(
    "dim.Table",
    function(x) {
      call("dim.Table")
      c(1L, 1L)
    },
    .GlobalEnv
  )
  expect_identical(describe(table, "arrow"), "Table")
  rm(list = "dim.Table", envir = .GlobalEnv)
  makeActiveBinding(
    "dim.Table",
    function() {
      call("active dim.Table")
      stop("forced")
    },
    .GlobalEnv
  )
  expect_identical(describe(table, "arrow"), "Table")
  expect_identical(describe(table, "arrow"), "Table")
  rm(list = "dim.Table", envir = .GlobalEnv)
  # Package methods read fields with `$`, whose lookup would force this one.
  makeActiveBinding(
    "$.Table",
    function() {
      call("active $.Table")
      stop("forced")
    },
    .GlobalEnv
  )
  expect_identical(describe(table, "arrow"), "Table")
  rm(list = "$.Table", envir = .GlobalEnv)
  expect_identical(calls, character())
  # A check that fails, here on a method name over the limit for a variable
  # name, leaves the class alone instead of failing the whole view.
  long <- fake(c("Table", "ArrowTabular", "ArrowObject", strrep("a", 10000L)))
  expect_identical(describe(long, "arrow"), "Table")
})

# The Workspace view describes such tables at the root and below it.
# requireNamespace() loads the package that the description requires.
if (requireNamespace("nanoarrow", quietly = TRUE)) {
  local({
    env <- sess:::.sess_env
    previous_snapshot <- env$workspace_snapshot
    previous_revision <- env$workspace_revision
    symbol <- "workspace_refresh_stream"
    previous <- mget(intersect(symbol, ls(.GlobalEnv)), .GlobalEnv)
    on.exit({
      rm(list = intersect(symbol, ls(.GlobalEnv)), envir = .GlobalEnv)
      list2env(previous, envir = .GlobalEnv)
      env$workspace_snapshot <- previous_snapshot
      env$workspace_revision <- previous_revision
    })
    # An environment-backed object of a loaded package, otherwise shown as <environment>.
    stream <- new.env(parent = emptyenv())
    class(stream) <- "nanoarrow_array_stream"
    assign(symbol, stream, .GlobalEnv)
    expect_identical(sess:::get_workspace_data()$globalenv[[symbol]]$str, "nanoarrow_array_stream")
    # A class matched by itself also covers subclasses, named by their first class.
    class(stream) <- c("sess_test_stream", "nanoarrow_array_stream")
    assign(symbol, list(s = stream), .GlobalEnv)
    children <- sess:::get_workspace_children(symbol)$children
    expect_identical(children[[1L]]$str, "$ s: sess_test_stream")
  })
}

# One variable that cannot be read must not hide the others.
local({
  env <- sess:::.sess_env
  previous_snapshot <- env$workspace_snapshot
  previous_revision <- env$workspace_revision
  # Unused names, so that cleanup cannot remove a variable of the caller.
  symbols <- basename(tempfile(c("workspace_readable_", "workspace_failing_")))
  on.exit({
    rm(list = intersect(symbols, ls(.GlobalEnv, all.names = TRUE)), envir = .GlobalEnv)
    env$workspace_snapshot <- previous_snapshot
    env$workspace_revision <- previous_revision
  })
  assign(symbols[[1L]], 1:3, .GlobalEnv)
  delayedAssign(symbols[[2L]], stop("private detail"), assign.env = .GlobalEnv)

  snapshot <- sess:::get_workspace_data()
  expect_identical(snapshot$globalenv[[symbols[[1L]]]]$length, 3L)
  expect_identical(
    snapshot$globalenv[[symbols[[2L]]]],
    list(class = "unavailable", type = "unavailable", str = "(unavailable)", has_children = FALSE)
  )

  # A repeated failure is not a change. R can warn when it retries the promise.
  expect_identical(
    suppressWarnings(sess:::get_workspace_data(snapshot$revision)),
    list(revision = snapshot$revision, unchanged = TRUE)
  )

  # Assigning a value makes the variable available again.
  assign(symbols[[2L]], "a", .GlobalEnv)
  recovered <- sess:::get_workspace_data(snapshot$revision)
  expect_true(recovered$revision > snapshot$revision)
  expect_identical(recovered$globalenv[[symbols[[2L]]]]$type, "character")
})
