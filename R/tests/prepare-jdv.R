# Run with the freshly installed sess on R_LIBS. All jdv candidates are local fixtures.
loadNamespace("sess")
loadNamespace("processx")
loadNamespace("jsonlite")
loadNamespace("later")
local({
  root <- tempfile("prepare-jdv-")
  dir.create(root)
  on.exit(unlink(root, recursive = TRUE), add = TRUE)
  helpers <- normalizePath(file.path("R", c("tool-library.R", "tool-consent.R", "prepare-tools.R")))
  source(helpers[[1L]], local = TRUE)

  fixture <- function(version, broken = FALSE) {
    package <- file.path(root, paste0("source-", version, if (broken) "-broken"), "jdv")
    dir.create(file.path(package, "R"), recursive = TRUE)
    writeLines(
      c(
        "Package: jdv",
        paste("Version:", version),
        "Title: Local Viewer Fixture",
        "Description: A local test fixture for the viewer.",
        "License: MIT",
        "Author: Test Author",
        "Maintainer: Test Author <test@example.com>"
      ),
      file.path(package, "DESCRIPTION")
    )
    writeLines("exportPattern('^jdv_')", file.path(package, "NAMESPACE"))
    writeLines(
      c(
        "state <- new.env(parent=emptyenv())",
        "jdv_connection <- function() if (is.null(state$address)) list(state='disconnected') else list(state='connected', address=state$address)",
        "jdv_connect <- function(address) state$address <- address",
        "jdv_disconnect <- function() state$address <- NULL",
        "jdv_binding <- function(...) NULL",
        "jdv_register <- function(x, title, ...) {",
        "  options(test.jdv.open=list(title=title, address=state$address))",
        "  list(id='fixture', generation=1L)",
        "}",
        if (broken) ".onLoad <- function(...) stop('fixture load failure')"
      ),
      file.path(package, "R", "fixture.R")
    )
    package
  }
  run_r <- function(args) {
    output <- system2(file.path(R.home("bin"), "R"), args, stdout = TRUE, stderr = TRUE)
    if (!is.null(attr(output, "status"))) {
      stop(paste(output, collapse = "\n"))
    }
    invisible(output)
  }
  repository <- function(package, name) {
    repo <- file.path(root, name)
    contrib <- file.path(repo, "src", "contrib")
    dir.create(contrib, recursive = TRUE)
    original <- setwd(contrib)
    on.exit(setwd(original))
    run_r(c("CMD", "build", shQuote(package)))
    tools::write_PACKAGES(".", type = "source")
    paste0("file:///", sub("^/", "", normalizePath(repo, winslash = "/")))
  }
  old <- fixture("0.0.1")
  valid <- fixture("0.1.0")
  repo <- repository(valid, "valid")
  broken_repo <- repository(fixture("0.1.0", broken = TRUE), "broken")
  install <- function(package, library) {
    dir.create(library, recursive = TRUE)
    run_r(c("CMD", "INSTALL", "-l", shQuote(library), shQuote(package)))
  }
  old_library <- file.path(root, "old-library")
  valid_library <- file.path(root, "valid-library")
  install(old, old_library)
  install(valid, valid_library)

  responder <- function(directory, decision, log) {
    script <- "
      args <- commandArgs(TRUE)
      deadline <- Sys.time() + 15
      repeat {
        requests <- list.files(args[[1L]], pattern='[.]request$', full.names=TRUE)
        if (length(requests)) break
        if (Sys.time() >= deadline) quit(status=1L)
        Sys.sleep(0.01)
      }
      writeLines(readLines(requests[[1L]]), args[[3L]])
      response <- sub('[.]request$', '.response', requests[[1L]])
      temporary <- paste0(response, '.tmp')
      writeLines(args[[2L]], temporary)
      stopifnot(file.rename(temporary, response))
    "
    script_path <- paste0(log, ".R")
    writeLines(script, script_path)
    processx::process$new(
      file.path(R.home("bin"), "Rscript"),
      c("--vanilla", script_path, directory, decision, log),
      stderr = paste0(log, ".err")
    )
  }

  check <- function(mode) {
    tool_root <- file.path(root, mode)
    consent <- file.path(tool_root, "consent")
    dir.create(consent, recursive = TRUE)
    opts <- options(
      repos = c(CRAN = if (mode == "failed") broken_repo else repo),
      pkgType = "source",
      test.jdv.open = NULL
    )
    paths <- .libPaths()
    user <- switch(
      mode,
      approved = old_library,
      old_loaded = old_library,
      compatible = valid_library,
      consent
    )
    .libPaths(c(user, .Library), include.site = FALSE)
    expected_paths <- .libPaths()
    if (mode == "old_loaded") {
      loadNamespace("jdv", lib.loc = old_library)
    }
    state <- sess:::.sess_env
    pipe <- processx::conn_create_pipepair()
    state$con <- pipe[[2L]]
    state$tempdir <- root
    state$latest_plot_path <- file.path(root, "plot.png")
    state$attach_jdv <- list(address = "fixture-address")
    sess:::.configure_jdv_tools(list(
      tool_root = tool_root,
      consent_directory = consent,
      library_helper = helpers[[1L]],
      consent_helper = helpers[[2L]],
      prepare_helper = helpers[[3L]]
    ))
    sess:::runtime_start(use_rstudioapi = FALSE, plot_backend = "standard")
    child <- NULL
    on.exit({
      if (!is.null(child)) {
        child$kill()
      }
      sess:::runtime_stop()
      sess:::.configure_jdv_tools(NULL)
      state$con <- NULL
      state$attach_jdv <- NULL
      lapply(pipe, close)
      if (isNamespaceLoaded("jdv")) {
        unloadNamespace("jdv")
      }
      .libPaths(paths)
      options(opts)
      rm(list = "jdv_fixture_root", envir = .GlobalEnv)
    })
    root_value <- list(table = data.frame(value = 1L))
    assign("jdv_fixture_root", root_value, envir = .GlobalEnv)
    selector <- list(list(kind = "index", value = 1L, name = "table"))
    log <- file.path(root, paste0(mode, ".consent"))
    if (mode %in% c("approved", "declined", "failed")) {
      child <- responder(consent, if (mode == "declined") "decline" else "approve", log)
    }
    if (mode == "approved") {
      # Missing nanoarrow must short-circuit before selecting or installing jdv.
      stopifnot(!requireNamespace("nanoarrow", quietly = TRUE))
      utils::View(structure(list(), class = "RecordBatchReader"))
      stopifnot(!isNamespaceLoaded("jdv"), !length(list.files(consent)))
      # A nested Workspace open never starts installation; it keeps the sess viewer.
      stopifnot(isTRUE(sess:::handle_workspace_view("jdv_fixture_root", selector)))
      stopifnot(!isNamespaceLoaded("jdv"), !length(list.files(consent)))
      payload <- processx::conn_read_chars(pipe[[1L]])
      stopifnot(grepl('"method":"dataview"', payload, fixed = TRUE))
    }
    if (mode == "compatible") {
      stopifnot(sess:::handle_workspace_view("jdv_fixture_root", selector))
      stopifnot(identical(getOption("test.jdv.open")$address, "fixture-address"))
    }
    # The Workspace root action currently evaluates this same View() expression.
    messages <- capture.output(
      View(get("jdv_fixture_root", envir = .GlobalEnv, inherits = FALSE), title = "root"),
      type = "message"
    )
    if (!is.null(child)) {
      child$wait(2000)
      stopifnot(child$get_exit_status() == 0L)
      plan <- readLines(log)
      stopifnot(identical(plan[c(4L, 6L)], c("once", "jdv")))
    }
    if (mode %in% c("approved", "compatible")) {
      actual <- normalizePath(getNamespaceInfo(asNamespace("jdv"), "path"))
      library <- if (mode == "approved") tool_library_path(tool_root) else valid_library
      stopifnot(identical(actual, normalizePath(file.path(library, "jdv"))))
      stopifnot(identical(getOption("test.jdv.open")$title, "root"))
      stopifnot(sess:::handle_workspace_view("jdv_fixture_root", selector))
      stopifnot(identical(getOption("test.jdv.open")$title, "jdv_fixture_root$table"))
    } else {
      stopifnot(is.null(getOption("test.jdv.open")))
      payload <- processx::conn_read_chars(pipe[[1L]])
      stopifnot(grepl('"method":"dataview"', payload, fixed = TRUE))
      expected <- switch(
        mode,
        declined = "not approved",
        failed = "could not prepare",
        old_loaded = "Restart R"
      )
      stopifnot(any(grepl(expected, messages, fixed = TRUE)))
    }
    stopifnot(identical(.libPaths(), expected_paths), !length(list.files(consent)))
  }

  for (mode in c("approved", "declined", "failed", "old_loaded", "compatible")) {
    check(mode)
  }
  stopifnot(identical(
    unname(read.dcf(file.path(old_library, "jdv", "DESCRIPTION"))[1L, "Version"]),
    "0.0.1"
  ))
})
cat("Managed jdv preparation tests passed\n")
