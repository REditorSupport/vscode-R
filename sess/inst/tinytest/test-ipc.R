# These tests cover the sess data viewer; keep it when jdv is installed.
options(sess.dataviewer = "sess")

# dispatch_message routes responses to pending_responses
local({
  .sess_env <- sess:::.sess_env
  orig_pending <- .sess_env$pending_responses
  on.exit(.sess_env$pending_responses <- orig_pending, add = TRUE)

  .sess_env$pending_responses <- list()

  response_line <- as.character(jsonlite::toJSON(
    list(jsonrpc = "2.0", id = "req_001", result = list(x = 1L)),
    auto_unbox = TRUE
  ))

  sess:::dispatch_message(response_line)

  expect_false(is.null(.sess_env$pending_responses[["req_001"]]))
  expect_equal(.sess_env$pending_responses[["req_001"]]$x, 1L)
})

# dispatch_message stores JSON-RPC errors with error class
local({
  .sess_env <- sess:::.sess_env
  orig_pending <- .sess_env$pending_responses
  on.exit(.sess_env$pending_responses <- orig_pending, add = TRUE)

  .sess_env$pending_responses <- list()

  error_line <- as.character(jsonlite::toJSON(
    list(
      jsonrpc = "2.0",
      id = "req_002",
      error = list(code = -32601L, message = "Method not found")
    ),
    auto_unbox = TRUE
  ))

  sess:::dispatch_message(error_line)

  resp <- .sess_env$pending_responses[["req_002"]]
  expect_false(is.null(resp))
  expect_inherits(resp, "json_rpc_error")
  expect_equal(resp$code, -32601L)
})

# Handler and serialization failures return RPC errors without breaking later requests.
local({
  .sess_env <- sess:::.sess_env
  orig_con <- .sess_env$con
  orig_dataviews <- .sess_env$dataviews
  pipe <- processx::conn_create_pipepair()
  on.exit(
    {
      .sess_env$con <- orig_con
      .sess_env$dataviews <- orig_dataviews
      lapply(pipe, close)
    },
    add = TRUE
  )
  .sess_env$con <- pipe[[2L]]
  request <- function(method, view_id) {
    sess:::dispatch_message(as.character(jsonlite::toJSON(
      list(jsonrpc = "2.0", id = "failure", method = method, params = list(view_id = view_id)),
      auto_unbox = TRUE
    )))
  }
  response <- function() {
    jsonlite::fromJSON(processx::conn_read_chars(pipe[[1L]]))
  }

  expect_warning(request("dataview_page", "missing"), "Unknown dataview id")
  failed <- response()
  expect_equal(failed$id, "failure")
  expect_equal(failed$error$code, -32603L)
  expect_true(grepl("Unknown dataview id", failed$error$message, fixed = TRUE))
  expect_null(failed$result)

  view_id <- sess:::dataview_register(data.frame(value = 1:2))$view_id
  # Force a serialization failure after the handler returns.
  .sess_env$dataviews[[view_id]]$columns[[2L]]$headerTooltip <- 1 + 2i
  expect_warning(request("dataview_init", view_id), "digits")
  failed <- response()
  expect_equal(failed$id, "failure")
  expect_equal(failed$error$code, -32603L)
  expect_true(grepl("digits", failed$error$message, fixed = TRUE))
  expect_null(failed$result)

  request("dataview_page", view_id)
  page <- response()
  expect_null(page$error)
  expect_equal(page$result$rows[["1"]], 1:2)
})

# ipc_write returns FALSE when no connection is open
local({
  .sess_env <- sess:::.sess_env
  orig_con <- .sess_env$con
  on.exit(.sess_env$con <- orig_con, add = TRUE)

  .sess_env$con <- NULL
  result <- sess:::ipc_write(list(jsonrpc = "2.0", method = "test"))
  expect_false(isTRUE(result))
})

# Environment expansion must retain visible members when hidden bindings exist (R6).
local({
  name <- basename(tempfile("workspace_environment_"))
  object <- new.env(parent = emptyenv())
  object$values <- list(first = 1L)
  object$.hidden <- TRUE
  assign(name, object, envir = .GlobalEnv)
  on.exit(rm(list = name, envir = .GlobalEnv), add = TRUE)

  page <- sess:::get_workspace_children(name)
  expect_equal(
    lapply(page$children, function(child) child$selector),
    list(list(kind = "name", value = "values"))
  )
})

# dataview init/page/dispose lifecycle works
local({
  .sess_env <- sess:::.sess_env
  orig_dataviews <- .sess_env$dataviews
  orig_con <- .sess_env$con
  pipe <- processx::conn_create_pipepair()
  on.exit(
    {
      .sess_env$dataviews <- orig_dataviews
      .sess_env$con <- orig_con
      lapply(pipe, close)
    },
    add = TRUE
  )
  .sess_env$con <- pipe[[2L]]

  .sess_env$dataviews <- list()

  df <- data.frame(
    a = c(
      1.54e-03,
      1.54e-04,
      1.54e-05,
      1.54e-06,
      6.65e-13,
      1.54e-100,
      -1.54e-05,
      0,
      1.23456789,
      42
    ),
    b = letters[1:10]
  )
  registration <- sess:::dataview_register(df)

  expect_true(is.character(registration$view_id))
  expect_equal(registration$total_rows, nrow(df))
  expect_length(registration$columns, 3)

  init_res <- sess:::handle_dataview_init(list(view_id = registration$view_id))
  expect_equal(init_res$totalRows, nrow(df))
  expect_length(init_res$columns, 3)

  page_res <- sess:::handle_dataview_page(list(
    view_id = registration$view_id,
    startRow = 0L,
    endRow = nrow(df) - 1L,
    sortModel = list(),
    filterModel = list()
  ))

  expected <- head(df$a, -1L)
  expect_equal(nrow(page_res$rows), nrow(df) - 1L)
  expect_equal(page_res$rows[["1"]], expected)

  sess:::rpc_reply("page", page_res)
  response <- jsonlite::fromJSON(processx::conn_read_chars(pipe[[1L]]))
  expect_true(all(abs(response$result$rows[["1"]] - expected) <= abs(expected) * 1e-14))

  disposed <- sess:::handle_dataview_dispose(list(
    view_id = registration$view_id,
    state_generation = registration$state_generation
  ))
  expect_true(isTRUE(disposed))
  expect_error(
    sess:::handle_dataview_init(list(view_id = registration$view_id)),
    "Unknown dataview id"
  )
})

# dataview paging applies global filter and sort
local({
  .sess_env <- sess:::.sess_env
  orig_dataviews <- .sess_env$dataviews
  on.exit(.sess_env$dataviews <- orig_dataviews, add = TRUE)

  .sess_env$dataviews <- list()

  df <- data.frame(a = c(1.54e-05, 3.54e-05, 2.54e-05), b = c("apple", "banana", "berry"))
  registration <- sess:::dataview_register(df)

  filtered <- sess:::handle_dataview_page(list(
    view_id = registration$view_id,
    startRow = 0L,
    endRow = 10L,
    sortModel = list(),
    filterModel = list("2" = list(filterType = "text", type = "contains", filter = "b"))
  ))

  expect_equal(filtered$totalRows, 2)
  expect_equal(nrow(filtered$rows), 2)
  expect_equal(filtered$rows[["2"]], c("banana", "berry"))

  sorted <- sess:::handle_dataview_page(list(
    view_id = registration$view_id,
    startRow = 0L,
    endRow = 10L,
    sortModel = list(list(colId = "1", sort = "desc")),
    filterModel = list()
  ))

  expect_equal(sorted$totalRows, 3)
  expect_equal(sorted$rows[["1"]], sort(df$a, decreasing = TRUE))

  for (value in df$a[1:2]) {
    filtered <- sess:::handle_dataview_page(list(
      view_id = registration$view_id,
      filterModel = list("1" = list(filterType = "number", type = "equals", filter = value))
    ))
    expect_equal(filtered$rows[["1"]], value, tolerance = 1e-14)
  }
})

# Runtime startup and shutdown are reversible and idempotent.
local({
  .sess_env <- sess:::.sess_env
  old_plot_path <- .sess_env$latest_plot_path
  old_dataviews <- .sess_env$dataviews
  old_dataview_registry <- .sess_env$dataview_registry
  .sess_env$latest_plot_path <- tempfile(fileext = ".png")
  on.exit(
    {
      sess:::runtime_stop()
      unlink(.sess_env$latest_plot_path)
      .sess_env$latest_plot_path <- old_plot_path
      .sess_env$dataviews <- old_dataviews
      .sess_env$dataview_registry <- old_dataview_registry
    },
    add = TRUE
  )

  utils_ns <- asNamespace("utils")
  old_view <- get("View", utils_ns, inherits = FALSE)
  old_options <- lapply(c("browser", "viewer", "page_viewer", "help_type", "device"), getOption)
  names(old_options) <- c("browser", "viewer", "page_viewer", "help_type", "device")
  old_plot_hook <- getHook("plot.new")
  old_grid_hook <- getHook("grid.newpage")
  old_help_method <- utils::getS3method("print", "help_files_with_topic", envir = baseenv())
  old_s3_registry <- getNamespaceInfo(utils_ns, "S3methods")

  stale_registry <- new.env(parent = emptyenv())
  assign("stale view", "stale_view_id", envir = stale_registry)
  .sess_env$dataviews <- list(stale_view_id = list())
  .sess_env$dataview_registry <- stale_registry
  sess:::runtime_stop()
  expect_equal(.sess_env$dataviews, list())
  expect_length(ls(.sess_env$dataview_registry, all.names = TRUE), 0L)

  sess:::runtime_start(use_rstudioapi = FALSE, plot_backend = "standard")
  expect_equal(.sess_env$dataviews, list())
  expect_length(ls(.sess_env$dataview_registry, all.names = TRUE), 0L)
  expect_true(isTRUE(sess:::.runtime_state()$active))
  expect_false(identical(get("View", utils_ns, inherits = FALSE), old_view))
  expect_true(is.function(getOption("viewer")))
  expect_false(identical(
    utils::getS3method("print", "help_files_with_topic", envir = baseenv()),
    old_help_method
  ))
  expect_identical(getNamespaceInfo(utils_ns, "S3methods"), old_s3_registry)
  expect_equal(length(grep("^sess.workspace$", getTaskCallbackNames())), 1L)
  expect_false(identical(getHook("plot.new"), old_plot_hook))
  expect_false(identical(getHook("grid.newpage"), old_grid_hook))

  dataview_data <- data.frame(value = 1:2)
  assign(
    "table:lifecycle dataview",
    "runtime_view_before_restart",
    envir = .sess_env$dataview_registry
  )
  utils::View(dataview_data, title = "lifecycle dataview")
  first_view_id <- get("table:lifecycle dataview", envir = .sess_env$dataview_registry)
  expect_identical(first_view_id, "runtime_view_before_restart")
  expect_true(first_view_id %in% names(.sess_env$dataviews))

  grDevices::pdf(NULL)
  sess:::.runtime_track_device()
  runtime_device <- grDevices::dev.cur()

  callbacks_after_first_start <- getTaskCallbackNames()
  sess:::runtime_start(use_rstudioapi = FALSE, plot_backend = "standard")
  expect_equal(.sess_env$dataviews, list())
  expect_length(ls(.sess_env$dataview_registry, all.names = TRUE), 0L)
  expect_equal(length(grep("^sess.workspace$", getTaskCallbackNames())), 1L)
  expect_equal(
    length(grep("^sess.plot$", getTaskCallbackNames())),
    length(grep("^sess.plot$", callbacks_after_first_start))
  )

  utils::View(dataview_data, title = "lifecycle dataview")
  second_view_id <- get("table:lifecycle dataview", envir = .sess_env$dataview_registry)
  expect_false(identical(first_view_id, second_view_id))
  expect_true(second_view_id %in% names(.sess_env$dataviews))

  sess:::runtime_stop()
  expect_equal(.sess_env$dataviews, list())
  expect_length(ls(.sess_env$dataview_registry, all.names = TRUE), 0L)
  expect_error(sess:::handle_dataview_init(list(view_id = second_view_id)), "Unknown dataview id")
  expect_false(isTRUE(sess:::.runtime_state()$active))
  expect_identical(get("View", utils_ns, inherits = FALSE), old_view)
  expect_identical(getOption("browser"), old_options$browser)
  expect_identical(getOption("viewer"), old_options$viewer)
  expect_identical(getOption("page_viewer"), old_options$page_viewer)
  expect_identical(getOption("help_type"), old_options$help_type)
  expect_identical(getOption("device"), old_options$device)
  expect_identical(getHook("plot.new"), old_plot_hook)
  expect_identical(getHook("grid.newpage"), old_grid_hook)
  expect_false(runtime_device %in% grDevices::dev.list())
  expect_identical(
    utils::getS3method("print", "help_files_with_topic", envir = baseenv()),
    old_help_method
  )
  expect_identical(getNamespaceInfo(utils_ns, "S3methods"), old_s3_registry)
  expect_equal(length(grep("^sess.workspace$", getTaskCallbackNames())), 0L)
  expect_equal(length(grep("^sess.plot$", getTaskCallbackNames())), 0L)
})

# Cleanup preserves options and bindings changed by user code after startup.
local({
  .sess_env <- sess:::.sess_env
  old_plot_path <- .sess_env$latest_plot_path
  .sess_env$latest_plot_path <- tempfile(fileext = ".png")
  utils_ns <- asNamespace("utils")
  original_view <- get("View", utils_ns, inherits = FALSE)
  binding_was_locked <- bindingIsLocked("View", utils_ns)
  original_viewer <- getOption("viewer")
  user_view <- function(...) {
    "user view"
  }
  user_viewer <- function(...) {
    "user viewer"
  }
  on.exit(
    {
      sess:::runtime_stop()
      if (binding_was_locked) {
        unlockBinding("View", utils_ns)
      }
      assign("View", original_view, envir = utils_ns)
      if (binding_was_locked) {
        lockBinding("View", utils_ns)
      }
      options(viewer = original_viewer)
      unlink(.sess_env$latest_plot_path)
      .sess_env$latest_plot_path <- old_plot_path
    },
    add = TRUE
  )

  sess:::runtime_start(use_rstudioapi = FALSE, plot_backend = "standard")
  options(viewer = user_viewer)
  if (binding_was_locked) {
    unlockBinding("View", utils_ns)
  }
  assign("View", user_view, envir = utils_ns)
  if (binding_was_locked) {
    lockBinding("View", utils_ns)
  }
  sess:::runtime_stop()

  expect_identical(getOption("viewer"), user_viewer)
  expect_identical(get("View", utils_ns, inherits = FALSE), user_view)
})

# rstudioapi overrides and its package-load hook are restored at runtime stop.
local({
  if (!requireNamespace("rstudioapi", quietly = TRUE)) {
    return(invisible(NULL))
  }
  rstudioapi_ns <- asNamespace("rstudioapi")
  if (!exists("isAvailable", envir = rstudioapi_ns, inherits = FALSE)) {
    return(invisible(NULL))
  }

  .sess_env <- sess:::.sess_env
  old_plot_path <- .sess_env$latest_plot_path
  .sess_env$latest_plot_path <- tempfile(fileext = ".png")
  original_is_available <- get("isAvailable", rstudioapi_ns, inherits = FALSE)
  rstudioapi_hook_name <- packageEvent("rstudioapi", "onLoad")
  original_load_hook <- getHook(rstudioapi_hook_name)
  on.exit(
    {
      sess:::runtime_stop()
      unlink(.sess_env$latest_plot_path)
      .sess_env$latest_plot_path <- old_plot_path
    },
    add = TRUE
  )

  sess:::runtime_start(use_rstudioapi = TRUE, plot_backend = "standard")
  expect_false(identical(
    get("isAvailable", rstudioapi_ns, inherits = FALSE),
    original_is_available
  ))
  expect_false(identical(getHook(rstudioapi_hook_name), original_load_hook))

  sess:::runtime_stop()
  expect_identical(get("isAvailable", rstudioapi_ns, inherits = FALSE), original_is_available)
  expect_identical(getHook(rstudioapi_hook_name), original_load_hook)
})

# An empty ready-read is EOF only after processx confirms no more data can
# arrive. Errors from the EOF check are treated conservatively as still open.
local({
  if (!requireNamespace("processx", quietly = TRUE)) {
    return(invisible(NULL))
  }
  cons <- tryCatch(processx::conn_create_pipepair(), error = function(e) NULL)
  if (is.null(cons)) {
    return(invisible(NULL))
  }
  on.exit(
    {
      try(close(cons[[1L]]), silent = TRUE)
      try(close(cons[[2L]]), silent = TRUE)
    },
    add = TRUE
  )

  expect_false(sess:::.transport_empty_read_is_eof(cons[[2L]]))
  expect_false(sess:::.transport_empty_read_is_eof(NULL))
  close(cons[[1L]])
  # Windows can report a closed pipe as a read error (system error 5) instead
  # of returning an empty string; the polling cleanup path is tested below.
  chunk <- tryCatch(processx::conn_read_chars(cons[[2L]]), error = function(e) NULL)
  expect_true(is.null(chunk) || !length(chunk) || !any(nzchar(chunk)))
  if (!is.null(chunk) && length(chunk)) {
    expect_true(sess:::.transport_empty_read_is_eof(cons[[2L]]))
  }
})

# EOF observed by the polling loop stops the runtime and releases the transport
# on every platform without depending on a Unix-domain socket.
local({
  if (!requireNamespace("processx", quietly = TRUE)) {
    return(invisible(NULL))
  }
  cons <- tryCatch(processx::conn_create_pipepair(), error = function(e) NULL)
  if (is.null(cons)) {
    return(invisible(NULL))
  }

  .sess_env <- sess:::.sess_env
  old_plot_path <- .sess_env$latest_plot_path
  .sess_env$latest_plot_path <- tempfile(fileext = ".png")
  on.exit(
    {
      sess:::.transport_disconnect(silent = TRUE)
      try(close(cons[[1L]]), silent = TRUE)
      try(close(cons[[2L]]), silent = TRUE)
      unlink(.sess_env$latest_plot_path)
      .sess_env$latest_plot_path <- old_plot_path
    },
    add = TRUE
  )

  .sess_env$con <- cons[[2L]]
  .sess_env$transport_generation <- if (is.null(.sess_env$transport_generation)) {
    1L
  } else {
    .sess_env$transport_generation + 1L
  }
  sess:::runtime_start(use_rstudioapi = FALSE, plot_backend = "standard")
  expect_true(isTRUE(sess:::.runtime_state()$active))

  close(cons[[1L]])
  sess:::poll_connection(.sess_env$transport_generation)
  # A processx poll may return NULL once immediately after peer closure before
  # reporting readable EOF. Let the recurring poll callback observe that EOF.
  for (i in seq_len(50L)) {
    if (is.null(.sess_env$con)) {
      break
    }
    Sys.sleep(0.02)
    later::run_now()
  }
  expect_null(.sess_env$con)
  expect_false(isTRUE(sess:::.runtime_state()$active))
  expect_equal(length(grep("^sess.workspace$", getTaskCallbackNames())), 0L)
})

# Workspace task callbacks defer the notification, then check runtime and
# transport state before sending it.
local({
  if (!requireNamespace("processx", quietly = TRUE)) {
    return(invisible(NULL))
  }
  cons <- tryCatch(processx::conn_create_pipepair(), error = function(e) NULL)
  if (is.null(cons)) {
    return(invisible(NULL))
  }

  .sess_env <- sess:::.sess_env
  state <- sess:::.runtime_state()
  old_con <- .sess_env$con
  old_generation <- .sess_env$transport_generation
  old_active <- state$active
  on.exit(
    {
      .sess_env$con <- old_con
      .sess_env$transport_generation <- old_generation
      state$active <- old_active
      try(close(cons[[1L]]), silent = TRUE)
      try(close(cons[[2L]]), silent = TRUE)
    },
    add = TRUE
  )

  .sess_env$con <- cons[[2L]]
  .sess_env$transport_generation <- if (is.null(old_generation)) 1L else old_generation + 1L
  generation <- .sess_env$transport_generation
  state$active <- TRUE

  scheduled <- list()
  scheduler <- function(callback, delay) {
    expect_equal(delay, 0)
    scheduled[[length(scheduled) + 1L]] <<- callback
  }
  expect_true(sess:::.workspace_update_task_callback(schedule = scheduler))
  expect_length(scheduled, 1L)
  expect_false(identical(processx::poll(list(cons[[1L]]), 0L)[[1L]], "ready"))
  scheduled[[1L]]()
  sent <- jsonlite::fromJSON(processx::conn_read_chars(cons[[1L]]))
  expect_equal(sent$method, "workspace_updated")

  state$active <- FALSE
  expect_false(sess:::.workspace_update_task_callback(schedule = scheduler))
  state$active <- TRUE
  expect_true(sess:::.workspace_update_task_callback(schedule = scheduler))
  state$active <- FALSE
  scheduled[[2L]]()
  expect_false(identical(processx::poll(list(cons[[1L]]), 0L)[[1L]], "ready"))

  state$active <- TRUE
  expect_true(sess:::.workspace_update_task_callback(schedule = scheduler))
  .sess_env$transport_generation <- generation + 1L
  scheduled[[3L]]()
  expect_false(identical(processx::poll(list(cons[[1L]]), 0L)[[1L]], "ready"))
})

# NDJSON framing round-trips through a Unix-domain socket. Windows uses named
# pipes and is covered by the extension's IPC tests instead.
local({
  if (!requireNamespace("processx", quietly = TRUE) || .Platform$OS.type == "windows") {
    # This check specifically exercises Unix-domain socket framing.
    return(invisible(NULL))
  }

  pipe_path <- tempfile(fileext = ".sock")
  cons <- new.env()
  on.exit(
    {
      for (nm in ls(cons)) {
        try(close(cons[[nm]]), silent = TRUE)
      }
      unlink(pipe_path)
    },
    add = TRUE
  )

  res <- {
    cons$server <- processx::conn_create_unix_socket(pipe_path, encoding = "")
    cons$client <- processx::conn_connect_unix_socket(pipe_path, encoding = "")

    # Accept the incoming client on the server side
    processx::poll(list(cons$server), 1000L)
    processx::conn_accept_unix_socket(cons$server)
    cons$conn <- cons$server

    # Write a NDJSON line from client to server
    msg <- list(jsonrpc = "2.0", method = "ping", params = list(value = 42L))
    line <- paste0(jsonlite::toJSON(msg, auto_unbox = TRUE), "\n")
    processx::conn_write(cons$client, line)

    # Poll and read on server side
    ready <- processx::poll(list(cons$conn), 1000L)
    received <- processx::conn_read_chars(cons$conn)
    parsed <- jsonlite::fromJSON(trimws(received), simplifyVector = FALSE)
    list(
      ready = ready[[1]],
      received = received,
      method = parsed$method,
      value = parsed$params$value
    )
  }

  expect_equal(res$ready, "ready")
  expect_true(nzchar(res$received))
  expect_equal(res$method, "ping")
  expect_equal(res$value, 42L)
})

# Run the wire peer independently of the client's synchronous attach wait.
attach_peer <- function(mode = "accept") {
  path <- if (.Platform$OS.type == "windows") {
    paste0("\\\\?\\pipe\\", basename(tempfile("sess-attach-")))
  } else {
    tempfile(fileext = ".sock")
  }
  ready <- tempfile()
  request <- tempfile()
  serve <- function(path, ready, request, mode) {
    server <- processx::conn_create_unix_socket(path, encoding = "")
    on.exit(close(server))
    file.create(ready)
    processx::poll(list(server), 5000L)
    processx::conn_accept_unix_socket(server)
    buffer <- ""
    while (!grepl("\n", buffer, fixed = TRUE)) {
      if (!identical(processx::poll(list(server), 5000L)[[1L]], "ready")) {
        stop("Attach request did not arrive")
      }
      buffer <- paste0(buffer, processx::conn_read_chars(server))
    }
    writeLines(sub("\n.*$", "", buffer), request)
    attach <- jsonlite::fromJSON(readLines(request))
    write_frame <- function(frame) {
      bytes <- charToRaw(frame)
      while (length(bytes)) {
        bytes <- processx::conn_write(server, bytes)
      }
    }
    if (mode == "eof") {
      return()
    }
    payload <- if (mode == "reject") {
      list(error = list(code = -32602L, message = "Bad metadata"))
    } else {
      list(result = list(jdv = NULL))
    }
    ack <- paste0(
      jsonlite::toJSON(
        c(list(jsonrpc = "2.0", id = attach$id), payload),
        auto_unbox = TRUE,
        null = "null"
      ),
      "\n"
    )
    if (mode == "split") {
      first <- '{"jsonrpc":"2.0","id":11,"method":"workspace","params":{}}'
      second <- '{"jsonrpc":"2.0","id":12,"method":"workspace","params":{}}'
      write_frame(substr(ack, 1L, 10L))
      Sys.sleep(0.05)
      write_frame(paste0(substr(ack, 11L, nchar(ack)), first, "\n", substr(second, 1L, 12L)))
      Sys.sleep(0.2)
      write_frame(paste0(substr(second, 13L, nchar(second)), "\n"))
    } else if (mode != "silent") {
      write_frame(ack)
    }
    Sys.sleep(30)
  }
  script <- tempfile(fileext = ".R")
  writeLines(
    c("serve <-", deparse(serve), "do.call(serve, as.list(commandArgs(trailingOnly = TRUE)))"),
    script
  )
  peer <- processx::process$new(
    file.path(R.home("bin"), "Rscript"),
    c("--vanilla", script, path, ready, request, mode),
    stderr = "|",
    cleanup_tree = TRUE
  )
  deadline <- Sys.time() + 5
  while (!file.exists(ready) && peer$is_alive() && Sys.time() < deadline) {
    Sys.sleep(0.01)
  }
  if (!file.exists(ready)) {
    peer$kill()
    unlink(script)
    stop("Attach peer did not start: ", paste(peer$read_all_error(), collapse = "\n"))
  }
  list(
    path = path,
    request = request,
    close = function() {
      peer$kill()
      unlink(c(script, ready, request, if (.Platform$OS.type != "windows") path))
    }
  )
}

local({
  # attach accepts a split acknowledgement and preserves following frames
  peer <- attach_peer("split")
  on.exit({
    sess:::.transport_disconnect(silent = TRUE)
    peer$close()
  })
  env <- new.env(parent = asNamespace("sess"))
  for (name in c("connect", "poll_connection")) {
    fun <- get(name, asNamespace("sess"))
    environment(fun) <- env
    assign(name, fun, env)
  }
  ids <- integer()
  env$dispatch_message <- function(line) {
    expect_true(isTRUE(sess:::.runtime_state()$active))
    ids <<- c(ids, jsonlite::fromJSON(line)$id)
  }
  expect_true(env$connect(peer$path, use_rstudioapi = FALSE, plot_backend = "standard"))
  deadline <- Sys.time() + 2
  while (length(ids) < 2L && Sys.time() < deadline) {
    later::run_now(0.1)
  }
  expect_identical(ids, c(11L, 12L))
})

local({
  # attach closes a connection on rejection, EOF, or deadline
  env <- new.env(parent = asNamespace("sess"))
  for (name in c("connect", ".await_attach")) {
    fun <- get(name, asNamespace("sess"))
    environment(fun) <- env
    assign(name, fun, env)
  }
  env$.attach_timeout <- 0.2
  for (mode in c("reject", "eof", "silent")) {
    peer <- attach_peer(mode)
    tryCatch(
      {
        output <- capture.output(
          connected <- env$connect(peer$path, use_rstudioapi = FALSE, plot_backend = "standard")
        )
        expected <- switch(
          mode,
          reject = "rejected the session attachment: Bad metadata",
          eof = "closed before VS Code acknowledged",
          silent = "Timed out waiting for VS Code to acknowledge"
        )
        expect_true(any(grepl(expected, output, fixed = TRUE)))
        expect_false(connected)
        expect_null(sess:::.sess_env$con)
        expect_identical(sess:::.sess_env$read_buffer, "")
        expect_identical(sess:::.sess_env$pending_responses, list())
        expect_false(isTRUE(sess:::.runtime_state()$active))
      },
      finally = peer$close()
    )
  }
})

# A peer disappearing while a request is waiting stops the runtime, and a new
# discovery reconnect starts a fresh runtime without duplicating callbacks.
local({
  .sess_env <- sess:::.sess_env
  if (!requireNamespace("processx", quietly = TRUE) || .Platform$OS.type == "windows") {
    return(invisible(NULL))
  }

  first <- attach_peer()
  discovery <- tempfile(fileext = ".json")
  old_discovery <- Sys.getenv("SESS_DISCOVERY_FILE", unset = NA_character_)
  Sys.setenv(SESS_DISCOVERY_FILE = discovery)
  publish <- function(endpoint) {
    writeLines(
      jsonlite::toJSON(list(version = 1L, endpoint = endpoint), auto_unbox = TRUE),
      discovery
    )
  }
  publish(first$path)
  on.exit(
    {
      if (is.na(old_discovery)) {
        Sys.unsetenv("SESS_DISCOVERY_FILE")
      } else {
        Sys.setenv(SESS_DISCOVERY_FILE = old_discovery)
      }
      unlink(discovery)
    },
    add = TRUE
  )
  identity <- sess:::.session_id()
  utils_ns <- asNamespace("utils")
  original_view <- get("View", utils_ns, inherits = FALSE)
  option_names <- c("browser", "viewer", "page_viewer", "help_type", "device")
  original_options <- lapply(option_names, getOption)
  names(original_options) <- option_names
  original_help_method <- utils::getS3method("print", "help_files_with_topic", envir = baseenv())
  original_plot_hook <- getHook("plot.new")
  original_grid_hook <- getHook("grid.newpage")
  second <- NULL
  on.exit(
    {
      sess:::.transport_disconnect()
      first$close()
      if (!is.null(second)) second$close()
    },
    add = TRUE
  )

  connected <- sess::connect(
    endpoint = first$path,
    use_rstudioapi = FALSE,
    plot_backend = "standard"
  )
  expect_true(connected)
  if (!isTRUE(connected)) {
    return(invisible(NULL))
  }

  first$close()
  result <- suppressWarnings(sess::request_client("test/disconnect_wait"))
  expect_false(isTRUE(result))
  expect_null(.sess_env$con)
  expect_false(isTRUE(sess:::.runtime_state()$active))
  expect_identical(get("View", utils_ns, inherits = FALSE), original_view)
  expect_identical(getOption("browser"), original_options$browser)
  expect_identical(getOption("viewer"), original_options$viewer)
  expect_identical(getOption("page_viewer"), original_options$page_viewer)
  expect_identical(getOption("help_type"), original_options$help_type)
  expect_identical(getOption("device"), original_options$device)
  expect_identical(
    utils::getS3method("print", "help_files_with_topic", envir = baseenv()),
    original_help_method
  )
  expect_identical(getHook("plot.new"), original_plot_hook)
  expect_identical(getHook("grid.newpage"), original_grid_hook)
  expect_equal(length(grep("^sess.workspace$", getTaskCallbackNames())), 0L)
  expect_equal(length(grep("^sess.plot$", getTaskCallbackNames())), 0L)

  second <- attach_peer()
  publish(second$path)
  deadline <- Sys.time() + 5
  while (is.null(.sess_env$con) && Sys.time() < deadline) {
    later::run_now(0.1)
  }
  expect_false(is.null(.sess_env$con))
  expect_equal(sess:::.session_id(), identity)
  expect_false(.sess_env$reconnect$options$use_rstudioapi)
  expect_equal(.sess_env$reconnect$options$plot_backend, "standard")
  expect_null(.sess_env$attachment_id)
  expect_true(.sess_env$auto_activate)
  attach_message <- jsonlite::fromJSON(readLines(second$request), simplifyVector = FALSE)
  expect_equal(attach_message$method, "attach")
  expect_false("attachment_id" %in% names(attach_message$params))
  expect_false("auto_activate" %in% names(attach_message$params))
  expect_true(isTRUE(sess:::.runtime_state()$active))
  expect_equal(length(grep("^sess.workspace$", getTaskCallbackNames())), 1L)
  sess:::.transport_disconnect()
  expect_null(.sess_env$con)
  expect_false(isTRUE(sess:::.runtime_state()$active))
})

# A transport write failure also stops the runtime promptly.
local({
  .sess_env <- sess:::.sess_env
  if (!requireNamespace("processx", quietly = TRUE) || .Platform$OS.type == "windows") {
    return(invisible(NULL))
  }

  peer <- attach_peer()
  on.exit({
    sess:::.transport_disconnect()
    peer$close()
  })
  expect_true(sess::connect(
    endpoint = peer$path,
    use_rstudioapi = FALSE,
    plot_backend = "standard"
  ))

  close(.sess_env$con)
  sent <- suppressWarnings(sess:::ipc_write(list(method = "test/write_failure")))
  expect_false(isTRUE(sent))
  expect_null(.sess_env$con)
  expect_false(isTRUE(sess:::.runtime_state()$active))
})

# A terminal profile connects before R attaches utils, so splitting a partial
# attach acknowledgement must rely on base R only.
local({
  code <- paste(
    'frames <- sess:::.split_ipc_frames("", c("first\\n", "sec"));',
    'stopifnot(identical(frames$lines, "first"), identical(frames$tail, "sec"));',
    'cat("split-ok")'
  )
  output <- suppressWarnings(system2(
    file.path(R.home("bin"), "Rscript"),
    c("--vanilla", "-e", shQuote(code)),
    env = c(
      "R_DEFAULT_PACKAGES=NULL",
      paste0("R_LIBS=", paste(.libPaths(), collapse = .Platform$path.sep))
    ),
    stdout = TRUE,
    stderr = TRUE
  ))
  expect_true(any(grepl("split-ok", output, fixed = TRUE)), info = paste(output, collapse = "\n"))
})
