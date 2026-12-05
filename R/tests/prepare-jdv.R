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
        "jdv_binding <- function(name, env) list(name=as.character(name), env=env)",
        "jdv_register <- function(x, title, binding=NULL, ...) {",
        "  options(test.jdv.open=list(title=title, address=state$address, binding=binding))",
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

  check_terminal_profile <- function() {
    tool_root <- file.path(root, "terminal-tools")
    managed <- tool_library_path(tool_root)
    install(valid, managed)
    endpoint <- if (.Platform$OS.type == "windows") {
      paste0("\\\\?\\pipe\\", basename(tempfile("profile-jdv-")))
    } else {
      tempfile(fileext = ".sock")
    }
    server <- processx::conn_create_unix_socket(endpoint, encoding = "")
    on.exit(close(server), add = TRUE)
    user_profile <- file.path(root, "user-profile.R")
    writeLines(
      c(
        "invisible(lapply(c('sess', 'processx', 'jsonlite', 'later'), loadNamespace))",
        ".libPaths(c(Sys.getenv('TEST_JDV_PROJECT_LIBRARY'), .Library), include.site=FALSE)"
      ),
      user_profile
    )
    child <- processx::process$new(
      file.path(R.home("bin"), "Rscript"),
      c(
        "--no-environ",
        "--no-site-file",
        "-e",
        paste(
          "stopifnot(!Sys.getenv('TEST_JDV_MANAGED') %in% normalizePath(.libPaths(), winslash='/'));",
          "utils::View(data.frame(a=1:2), title='profile viewer');",
          "stopifnot(identical(getOption('test.jdv.open')$address, 'profile-address'));",
          "stopifnot(identical(normalizePath(getNamespaceInfo(asNamespace('jdv'), 'path'), winslash='/'),",
          "paste0(Sys.getenv('TEST_JDV_MANAGED'), '/jdv')))"
        )
      ),
      env = c(
        "current",
        R_PROFILE_USER = normalizePath("R/profile.R"),
        R_PROFILE_USER_OLD = user_profile,
        R_LIBS = paste(.libPaths(), collapse = .Platform$path.sep),
        VSCODE_R_SESS_PKG_PATH = system.file(package = "sess"),
        VSCODE_R_SESS_ROOT = file.path(root, "sess-root"),
        VSCODE_R_SESS_CONSENT_DIRECTORY = file.path(root, "sess-consent"),
        VSCODE_R_SESS_SOURCE_HELPER = normalizePath("R/sess_source.R"),
        VSCODE_R_SESS_ATTACH_HELPER = normalizePath("R/attach_sess.R"),
        VSCODE_R_SESS_INSTALLER_HELPER = normalizePath("R/sess-package-install.R"),
        VSCODE_R_TOOL_ROOT = tool_root,
        VSCODE_R_TOOL_LIBRARY_HELPER = helpers[[1L]],
        VSCODE_R_TOOL_CONSENT_HELPER = helpers[[2L]],
        VSCODE_R_TOOL_PREPARE_HELPER = helpers[[3L]],
        VSCODE_R_SESS_STARTUP_FILE = "",
        SESS_ENDPOINT = endpoint,
        SESS_PLOT_BACKEND = "standard",
        SESS_RSTUDIOAPI = "FALSE",
        TEST_JDV_MANAGED = normalizePath(managed, winslash = "/"),
        TEST_JDV_PROJECT_LIBRARY = old_library
      ),
      stdout = file.path(root, "profile.out"),
      stderr = file.path(root, "profile.err")
    )
    on.exit(child$kill(), add = TRUE)
    diagnostic <- function() {
      paste(readLines(file.path(root, "profile.err")), collapse = "\n")
    }
    if (!identical(processx::poll(list(server), 10000L)[[1L]], "connect")) {
      stop("The terminal profile did not connect. ", diagnostic())
    }
    processx::conn_accept_unix_socket(server)
    if (!identical(processx::poll(list(server), 5000L)[[1L]], "ready")) {
      stop("The terminal profile did not send an attach request. ", diagnostic())
    }
    message <- jsonlite::fromJSON(processx::conn_read_chars(server))
    stopifnot(identical(message$method, "attach"), message$params$protocol_version == 3)
    bytes <- charToRaw(paste0(
      jsonlite::toJSON(
        list(
          jsonrpc = "2.0",
          id = message$id,
          result = list(jdv = list(address = "profile-address"))
        ),
        auto_unbox = TRUE
      ),
      "\n"
    ))
    while (length(bytes)) {
      bytes <- processx::conn_write(server, bytes)
    }
    child$wait(10000L)
    if (!identical(child$get_exit_status(), 0L)) stop(diagnostic())
  }

  counting_helper <- file.path(root, "counting-tool-library.R")
  dump_helper <- function(file) {
    paste(deparse(file), collapse = "")
  }
  writeLines(
    c(
      paste0("sys.source(", dump_helper(helpers[[1L]]), ", envir=environment())"),
      "original_plan <- tool_library_plan",
      "tool_library_plan <- function(...) {",
      "  options(test.jdv.plans=getOption('test.jdv.plans', 0L) + 1L)",
      "  original_plan(...)",
      "}"
    ),
    counting_helper
  )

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
      test.jdv.open = NULL,
      test.jdv.plans = 0L
    )
    paths <- .libPaths()
    user <- switch(
      mode,
      approved = old_library,
      old_loaded = old_library,
      arrow = old_library,
      compatible = valid_library,
      first_view = valid_library,
      consent
    )
    .libPaths(c(user, .Library), include.site = FALSE)
    expected_paths <- .libPaths()
    if (mode %in% c("arrow", "route_lost")) {
      install(valid, tool_library_path(tool_root))
    }
    if (mode == "old_loaded") {
      loadNamespace("jdv", lib.loc = old_library)
    }
    state <- sess:::.sess_env
    pipe <- processx::conn_create_pipepair()
    state$con <- pipe[[2L]]
    state$tempdir <- root
    state$latest_plot_path <- file.path(root, "plot.png")
    state$attach_jdv <- if (mode != "no_route") list(address = "fixture-address")
    state$jdv_offer_declined <- NULL
    sess:::.configure_jdv_tools(list(
      tool_root = tool_root,
      consent_directory = consent,
      library_helper = counting_helper,
      consent_helper = helpers[[2L]],
      prepare_helper = helpers[[3L]],
      require_live_consent = mode == "detached"
    ))
    sess:::runtime_start(use_rstudioapi = FALSE, plot_backend = "standard")
    child <- NULL
    on.exit({
      if (!is.null(child)) {
        child$kill()
      }
      sess:::runtime_stop()
      sess:::.configure_jdv_tools(NULL)
      state$jdv_offer_declined <- NULL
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
    if (mode %in% c("approved", "declined", "failed", "detached")) {
      decision <- if (mode %in% c("declined", "detached")) "decline" else "approve"
      child <- responder(consent, decision, log)
    }
    if (mode == "no_route") {
      # Without a listener to open at, jdv is neither loaded nor offered.
      child <- responder(consent, "approve", log)
      View(root_value, title = "no route")
      stopifnot(!isNamespaceLoaded("jdv"), getOption("test.jdv.plans") == 0L)
      stopifnot(!file.exists(log), !length(list.files(consent)))
      payload <- processx::conn_read_chars(pipe[[1L]])
      stopifnot(grepl('"method":"dataview"', payload, fixed = TRUE))
      return(invisible())
    }
    if (mode == "route_lost") {
      # The listener goes away while View() evaluates its argument, so jdv is
      # neither offered nor loaded from the managed library, where a compatible
      # version is already installed, even though the route was there when
      # View() began.
      child <- responder(consent, "approve", log)
      View(
        local({
          state$attach_jdv <- NULL
          root_value
        }),
        title = "route lost"
      )
      stopifnot(!isNamespaceLoaded("jdv"), getOption("test.jdv.plans") == 0L)
      stopifnot(!file.exists(log), !length(list.files(consent)))
      return(invisible())
    }
    if (mode == "first_view") {
      # The first direct View() loads an installed jdv before forcing its
      # argument, so it follows the variable without installing anything.
      stopifnot(!isNamespaceLoaded("jdv"))
      View(root_value, title = "first")
      opened <- getOption("test.jdv.open")
      stopifnot(identical(opened$title, "first"), getOption("test.jdv.plans") == 0L)
      stopifnot(identical(opened$binding$name, "root_value"))
      stopifnot(identical(opened$binding$env, environment()))
      return(invisible())
    }
    if (mode == "detached") {
      stale <- file.path(consent, ".jdv-consent-live-dead")
      stopifnot(file.create(stale), Sys.setFileTime(stale, Sys.time() - 10))
      suppressMessages(View(root_value, title = "detached"))
      stopifnot(getOption("test.jdv.plans") == 0L, !file.exists(log))
      unlink(stale)
      return(invisible())
    }
    if (mode == "arrow") {
      stopifnot(!requireNamespace("nanoarrow", quietly = TRUE))
      utils::View(structure(list(), class = "RecordBatchReader"))
      stopifnot(!isNamespaceLoaded("jdv"), getOption("test.jdv.plans") == 0L)
      return(invisible())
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
    messages <- capture.output(View(root_value, title = "root"), type = "message")
    if (mode == "approved") {
      # Known limitation: the View() that installs jdv does not follow the variable.
      stopifnot(is.null(getOption("test.jdv.open")$binding))
    }
    if (!is.null(child)) {
      child$wait(2000)
      stopifnot(child$get_exit_status() == 0L)
      plan <- readLines(log)
      stopifnot(identical(plan[c(4L, 6L)], c("once", "jdv")))
    }
    if (mode == "declined") {
      second_log <- paste0(log, ".second")
      child <- responder(consent, "decline", second_log)
      suppressMessages(View(root_value, title = "after decline"))
      stopifnot(getOption("test.jdv.plans") == 1L, !file.exists(second_log))
      .libPaths(c(valid_library, expected_paths), include.site = FALSE)
      View(root_value, title = "installed separately")
      stopifnot(identical(getOption("test.jdv.open")$title, "installed separately"))
      stopifnot(getOption("test.jdv.plans") == 1L)
      .libPaths(expected_paths, include.site = FALSE)
    } else if (mode %in% c("approved", "compatible")) {
      if (mode == "approved" && getRversion() >= "4.6.0") {
        View(root_value, title = "root")
        binding <- getOption("test.jdv.open")$binding
        stopifnot(identical(binding$name, "root_value"), identical(binding$env, environment()))
      }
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

  for (mode in c(
    "approved",
    "declined",
    "failed",
    "old_loaded",
    "compatible",
    "first_view",
    "no_route",
    "route_lost",
    "arrow",
    "detached"
  )) {
    check(mode)
  }
  check_terminal_profile()
  stopifnot(identical(
    unname(read.dcf(file.path(old_library, "jdv", "DESCRIPTION"))[1L, "Version"]),
    "0.0.1"
  ))
})
cat("Managed jdv preparation tests passed\n")
