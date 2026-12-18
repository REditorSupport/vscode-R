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
    "length.workspace_refresh_delayed_method",
    "workspace_refresh_dataset"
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
  expect_identical(snapshot$globalenv[[symbols[[2L]]]]$str, "data.frame: 3 x 2")
  expect_identical(snapshot$globalenv[[symbols[[3L]]]]$str, "<environment>")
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

  dataset <- new.env(parent = emptyenv())
  class(dataset) <- c("FileSystemDataset", "Dataset", "ArrowObject", "R6")
  dataset$num_cols <- 2L
  row_reads <- 0L
  makeActiveBinding("num_rows", function() {
    row_reads <<- row_reads + 1L
    stop("row count requested")
  }, dataset)
  assign("workspace_refresh_dataset", dataset, .GlobalEnv)
  dataset_snapshot <- sess:::get_workspace_data()
  item <- dataset_snapshot$globalenv$workspace_refresh_dataset
  expect_identical(item$str, "FileSystemDataset: 2 columns")
  expect_identical(item$length, 2L)
  expect_true(item$has_children)
  expect_null(item$dim)
  expect_identical(
    sess:::get_workspace_data(dataset_snapshot$revision),
    list(revision = dataset_snapshot$revision, unchanged = TRUE)
  )
  dataset$num_cols <- 1
  single <- sess:::get_workspace_data(dataset_snapshot$revision)
  expect_true(single$revision > dataset_snapshot$revision)
  expect_identical(single$globalenv$workspace_refresh_dataset$str, "FileSystemDataset: 1 column")
  dataset_summary <- function() sess:::get_workspace_data()$globalenv$workspace_refresh_dataset$str
  dataset$num_cols <- 0L
  expect_identical(dataset_summary(), "FileSystemDataset: 0 columns")
  for (invalid in list("2", TRUE, NA_real_, NaN, Inf, -Inf, -1, 1.5, numeric(), c(1, 2))) {
    dataset$num_cols <- invalid
    expect_identical(dataset_summary(), "FileSystemDataset")
  }
  rm("num_cols", envir = dataset)
  expect_identical(dataset_summary(), "FileSystemDataset")
  makeActiveBinding("num_cols", function() stop("schema unavailable"), dataset)
  expect_identical(dataset_summary(), "FileSystemDataset")
  class(dataset) <- "Dataset"
  expect_identical(dataset_summary(), "<environment>")
  expect_identical(row_reads, 0L)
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
