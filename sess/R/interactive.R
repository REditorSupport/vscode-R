# Rich events use pure R IPC; small stdout markers preserve console ordering.
.interactive_event_json <- function(type, data) {
  id <- .sess_env$interactive_id
  as.character(jsonlite::toJSON(
    c(list(type = type, executionId = if (is.null(id)) "" else id), data),
    auto_unbox = TRUE,
    null = "null",
    na = "null",
    digits = NA
  ))
}

.interactive_event <- function(type, data = list()) {
  if (!identical(.sess_env$interactive_pid, Sys.getpid())) {
    return(invisible(NULL))
  }
  id <- .sess_env$interactive_id
  json <- .interactive_event_json(type, data)
  # Bound encoded events before writing to the agent transport.
  # Agent-side display limits run only after parsing and cannot protect it from
  # oversized HTML, wide tables, or strings enlarged by JSON escaping.
  if (nchar(json, type = "bytes") > 2 * 1024 * 1024) {
    if (!is.null(data$handleId)) {
      .interactive_handle_close(data$handleId)
    }
    json <- as.character(jsonlite::toJSON(
      list(
        type = "truncated",
        executionId = if (is.null(id)) "" else id,
        message = "Rich output exceeds 2 MiB; display a smaller preview or save it to a file."
      ),
      auto_unbox = TRUE
    ))
  }
  if (isTRUE(.sess_env$interactive_managed)) {
    .sess_env$interactive_event_counter <- .sess_env$interactive_event_counter + 1L
    event_id <- .sess_env$interactive_event_counter
    rpc_send(
      "interactive_event",
      list(eventId = event_id, event = jsonlite::fromJSON(json, simplifyVector = FALSE))
    )
    reference <- jsonlite::toJSON(list(type = "event", eventId = event_id), auto_unbox = TRUE)
    encoded <- jsonlite::base64_enc(charToRaw(reference))
    marker <- paste0("\036", .sess_env$interactive_token, ":", encoded, "\037")
    # A stderr fence ensures the agent drains both pipes before finishing a cell.
    if (type == "finished") {
      fence <- paste0(
        "\036",
        .sess_env$interactive_token,
        ":",
        jsonlite::base64_enc(charToRaw('{"type":"flush"}')),
        "\037"
      )
      .interactive_write(.sess_env$interactive_stderr, fence)
    }
    .interactive_write(.sess_env$interactive_stdout, marker)
  } else {
    rpc_send("interactive_event", jsonlite::fromJSON(json, simplifyVector = FALSE))
  }
  invisible(NULL)
}

# Under arf, tell the agent which arf execution runs this submission, so that
# it can interrupt that execution by ID. The event carries arf's execution ID.
# Detect the routines on each call: on Unix arf registers them only after
# startup, so an early negative result must not be cached.
.interactive_arf_started <- function(id) {
  # arity-lint skip routine-registration: arf registers these routines in the embedding host, not in a package that sess could bind
  if (
    is.loaded("arf_api_version", PACKAGE = "(embedding)", type = ".Call") &&
      identical(.Call("arf_api_version", PACKAGE = "(embedding)"), 1L)
  ) {
    .Call(
      "arf_publish_event",
      "vscode-r.interactive.started",
      list(id = id),
      PACKAGE = "(embedding)"
    )
  }
  invisible(NULL)
}

.interactive_write <- function(connection, text) {
  remaining <- processx::conn_write(connection, charToRaw(enc2utf8(text)))
  while (is.raw(remaining) && length(remaining)) {
    remaining <- processx::conn_write(connection, remaining)
  }
  invisible(NULL)
}

.interactive_plot_context <- function(open_group = TRUE) {
  if (requireNamespace("jgd", quietly = TRUE) && "jgd" %in% names(grDevices::dev.list())) {
    id <- .sess_env$interactive_id
    context <- as.character(jsonlite::toJSON(
      list(
        executionId = if (is.null(id)) "" else id,
        vscodeRExecutionId = if (is.null(id)) "" else id
      ),
      auto_unbox = TRUE
    ))
    if (!is.null(id)) {
      if (!identical(names(grDevices::dev.cur()), "jgd")) {
        return(invisible(NULL))
      }
      try(jgd::jgd_frame_ext(context), silent = TRUE)
      device <- as.integer(grDevices::dev.cur())
      if (open_group && !device %in% .sess_env$interactive_plot_groups) {
        try(jgd::jgd_begin_group(context), silent = TRUE)
        .sess_env$interactive_plot_groups <- c(.sess_env$interactive_plot_groups, device)
      }
    } else {
      selected <- grDevices::dev.cur()
      if (identical(names(selected), "jgd")) {
        try(jgd::jgd_frame_ext(context), silent = TRUE)
      }
      devices <- grDevices::dev.list()
      for (device in intersect(
        .sess_env$interactive_plot_groups,
        devices[names(devices) == "jgd"]
      )) {
        grDevices::dev.set(device)
        try(jgd::jgd_end_group(), silent = TRUE)
        try(jgd::jgd_frame_ext(context), silent = TRUE)
      }
      if (selected %in% grDevices::dev.list()) {
        grDevices::dev.set(selected)
      }
      .sess_env$interactive_plot_groups <- integer()
    }
  }
}

.interactive_plot_new_page <- function() {
  device <- as.integer(grDevices::dev.cur())
  if (
    identical(names(grDevices::dev.cur()), "jgd") && device %in% .sess_env$interactive_plot_groups
  ) {
    # Close our execution marker before JGD resets its groups at a page boundary.
    try(jgd::jgd_end_group(), silent = TRUE)
    .sess_env$interactive_plot_groups <- setdiff(.sess_env$interactive_plot_groups, device)
  }
}

#' Connect an existing R frontend to a persistent Interactive agent
#'
#' @param config Path to the private JSON bootstrap configuration created by the agent.
#' @param managed Whether the agent owns the arf process and its output pipes.
#' @keywords internal
interactive_start <- function(config, managed = FALSE) {
  .jdv_load_available()
  if (isTRUE(.sess_env$interactive_connected)) {
    stop("This R process already belongs to an Interactive agent")
  }
  cfg <- jsonlite::read_json(config, simplifyVector = TRUE)
  if (!interactive()) {
    stop("The Interactive worker requires an interactive R frontend")
  }
  options(sess.quiet = TRUE)
  .sess_env$interactive_token <- cfg$token
  Sys.setenv(JGD_SOCKET = cfg$jgd, SESS_ENDPOINT = cfg$sess)
  attached <- connect(
    endpoint = cfg$sess,
    plot_backend = if (isTRUE(cfg$useJgd)) "jgd" else "standard"
  )
  if (!isTRUE(attached)) {
    stop("Could not connect to the session agent")
  }
  .sess_env$interactive_pid <- Sys.getpid()
  .sess_env$interactive_managed <- managed
  .sess_env$interactive_event_counter <- 0L
  if (managed) {
    # Write protocol frames directly, independent of sinks and frontend styling.
    # These wrappers do not own stdout/stderr; never explicitly close them.
    .sess_env$interactive_stdout <- processx::conn_create_fd(1L, close = FALSE)
    .sess_env$interactive_stderr <- processx::conn_create_fd(2L, close = FALSE)
  }
  .sess_env$interactive_connected <- TRUE
  .sess_env$interactive_id <- NULL
  .sess_env$interactive_plot_groups <- integer()
  .sess_env$interactive_seen <- new.env(parent = emptyenv())
  .sess_env$interactive_stop <- FALSE
  .sess_env$interactive_static <- !isTRUE(cfg$useJgd)
  .sess_env$interactive_last_plot <- NULL
  .sess_env$interactive_plot_page <- 0L
  .sess_env$interactive_last_plot_page <- NULL
  .sess_env$interactive_last_plot_data <- NULL
  if (isTRUE(cfg$useJgd)) {
    select_device <- grDevices::dev.set
    .runtime_rebind(
      "dev.set",
      function(which = grDevices::dev.next()) {
        result <- select_device(which)
        if (!is.null(.sess_env$interactive_id)) {
          .interactive_plot_context()
        }
        invisible(result)
      },
      ns = "grDevices"
    )
  }
  # Hooks also run through references already imported by stats/lattice.
  # Rebinding plot.new/grid.newpage misses those references and loses pages.
  for (name in c("plot.new", "grid.newpage")) {
    before_page <- local({
      grid_page <- identical(name, "grid.newpage")
      function() {
        if (isTRUE(.sess_env$interactive_static)) {
          current <- grDevices::dev.cur()
          owned <- current == 1L || current == getOption("sess.null_dev", -1L)
          # plot.new is also called for each panel of mfrow/mfcol/layout.
          new_page <- !isTRUE(.sess_env$interactive_capturing) &&
            owned &&
            (grid_page || current == 1L || isTRUE(graphics::par("page")))
          if (new_page) {
            .interactive_capture_plot()
            .sess_env$interactive_plot_page <- .sess_env$interactive_plot_page + 1L
            .sess_env$interactive_last_plot <- NULL
          }
        } else {
          .interactive_plot_new_page()
        }
      }
    })
    .runtime_set_hook(paste0("before.", name), before_page, "append")
    if (isTRUE(cfg$useJgd)) {
      .runtime_set_hook(name, .interactive_plot_context, "append")
    }
  }
  device <- getOption("device")
  if (is.function(device)) {
    options(
      device = local({
        original <- device
        function(...) {
          original(...)
          .interactive_plot_context(open_group = FALSE)
        }
      })
    )
  }
  if (!managed) {
    .sess_env$interactive_skip_task <- TRUE
    .sess_env$interactive_task <- addTaskCallback(function(expr, value, ok, visible) {
      if (isTRUE(.sess_env$interactive_skip_task)) {
        .sess_env$interactive_skip_task <- FALSE
        return(TRUE)
      }
      if (is.null(.sess_env$interactive_id)) {
        .interactive_event(
          "external",
          list(code = paste(deparse(expr), collapse = "\n"), success = ok)
        )
      }
      TRUE
    })
  }
  .interactive_event(
    "ready",
    list(
      pid = Sys.getpid(),
      version = R.version.string,
      rPath = file.path(R.home("bin"), if (.Platform$OS.type == "windows") "R.exe" else "R"),
      libraryPaths = as.list(.libPaths()),
      sessionId = .session_id(),
      nativeConsole = FALSE,
      jdv = .jdv_supported()
    )
  )
  invisible(NULL)
}

#' Evaluate an execution admitted by a persistent Interactive agent
#'
#' @param id Unique execution identifier within this R process.
#' @param code R code to evaluate in the global environment.
#' @param source Optional source-location metadata.
#' @keywords internal
interactive_execute <- function(id, code, source = NULL, jdv_revision = NULL) {
  .sess_env$interactive_skip_task <- TRUE
  if (!isTRUE(.sess_env$interactive_connected)) {
    stop("No Interactive agent connected")
  }
  if (!is.null(.sess_env$interactive_id)) {
    stop("R is already executing an Interactive request")
  }
  if (!is.character(id) || length(id) != 1L || !grepl("^[a-zA-Z0-9_-]{1,100}$", id)) {
    stop("Invalid execution identifier")
  }
  if (exists(id, envir = .sess_env$interactive_seen, inherits = FALSE)) {
    stop("Execution identifier already evaluated; query the agent for its result")
  }
  if (
    !is.null(jdv_revision) &&
      (!is.numeric(jdv_revision) || length(jdv_revision) != 1L || is.na(jdv_revision))
  ) {
    stop("Invalid jdv route revision")
  }
  assign(id, TRUE, envir = .sess_env$interactive_seen)
  .sess_env$interactive_id <- id
  # A viewer opened by this code needs the route the agent expected when it
  # dispatched the code, or a later one; see .jdv_route_address().
  .sess_env$interactive_jdv_revision <- jdv_revision
  .sess_env$interactive_plot_groups <- integer()
  on.exit(
    {
      .sess_env$interactive_id <- NULL
      .sess_env$interactive_jdv_revision <- NULL
      .interactive_plot_context()
    },
    add = TRUE
  )
  state <- "success"
  trace_state <- new.env(parent = emptyenv())
  trace_state$depth <- 0L
  diagnostic <- function(cnd, kind) {
    # Keep calls made by the submitted expression, not the worker, arf transport,
    # evaluation wrappers, or the condition handlers themselves.
    calls <- sys.calls()
    frames <- seq_along(calls)
    frames <- frames[frames > trace_state$depth]
    # R includes two frames for our eval call, one without a function identity.
    # Match only this exact leading wrapper, not user functions named `eval`.
    wrapper <- quote(withVisible(eval(expr, envir = .GlobalEnv)))
    if (length(frames) >= 3L && identical(calls[[frames[[1L]]]], wrapper)) {
      frames <- frames[-seq_len(3L)]
    }
    handlers <- list(
      on_error,
      on_warning,
      on_message,
      diagnostic,
      base::.handleSimpleError,
      base::.signalSimpleWarning,
      base::signalCondition
    )
    internal <- vapply(
      frames,
      function(frame) {
        any(vapply(handlers, function(fun) identical(sys.function(frame), fun), FALSE))
      },
      FALSE
    )
    if (any(internal)) {
      frames <- frames[seq_len(which(internal)[[1L]] - 1L)]
    }
    trace <- as.list(vapply(calls[frames], function(x) paste(deparse(x), collapse = " "), ""))
    .interactive_event(
      "condition",
      list(
        kind = kind,
        message = conditionMessage(cnd),
        call = paste(deparse(conditionCall(cnd)), collapse = "\n"),
        trace = trace
      )
    )
  }
  on_warning <- function(cnd) {
    if (getOption("warn") >= 2) {
      return()
    }
    if (getOption("warn") >= 0) {
      diagnostic(cnd, "warning")
    }
    invokeRestart("muffleWarning")
  }
  on_message <- function(cnd) {
    diagnostic(cnd, "message")
    invokeRestart("muffleMessage")
  }
  on_error <- function(cnd) {
    diagnostic(cnd, "error")
  }
  evaluate <- function() {
    # The agent can interrupt as soon as started arrives. Install the condition
    # handlers before publishing it or doing any interruptible setup work.
    .interactive_event("started")
    .interactive_arf_started(id)
    .interactive_plot_context()
    trace_state$depth <- sys.nframe()
    filename <- if (is.null(source$uri)) "<R Interactive>" else source$uri
    # Editor documents may use CRLF, which parse(text = ...) does not strip.
    code <- gsub("\r\n", "\n", code, fixed = TRUE)
    text <- strsplit(code, "\n", fixed = TRUE)[[1L]]
    expressions <- parse(text = code, srcfile = srcfilecopy(filename, text), keep.source = TRUE)
    for (expr in expressions) {
      .interactive_plot_context()
      value <- withVisible(eval(expr, envir = .GlobalEnv))
      assign(".Last.value", value$value, envir = .GlobalEnv)
      if (value$visible) {
        # data.table uses an explicit autoprint flag for := and set* operations;
        # withVisible() alone cannot distinguish them from an ordinary result.
        show <- !inherits(value$value, "data.table") || data.table::shouldPrint(value$value)
        if (show && !.interactive_rich_value(value$value)) print(value$value)
      }
      .interactive_capture_plot()
    }
  }
  tryCatch(
    withCallingHandlers(evaluate(), warning = on_warning, message = on_message, error = on_error),
    error = function(cnd) state <<- "error",
    interrupt = function(cnd) state <<- "interrupted"
  )
  .interactive_capture_plot()
  .interactive_event("finished", list(state = state))
  invisible(NULL)
}

.interactive_capture_plot <- function() {
  if (
    !isTRUE(.sess_env$interactive_static) ||
      isTRUE(.sess_env$interactive_capturing) ||
      grDevices::dev.cur() != getOption("sess.null_dev", -1L)
  ) {
    return()
  }
  .sess_env$interactive_capturing <- TRUE
  on.exit(
    {
      .sess_env$interactive_capturing <- FALSE
    },
    add = TRUE
  )
  record <- tryCatch(grDevices::recordPlot(), error = function(e) NULL)
  if (is.null(record)) {
    return()
  }
  commands <- as.list(record[[1L]])
  # Trailing par()/layout() calls configure future drawing; they do not paint this page.
  # Comparing the whole record also compares graphics state changed by par().
  while (length(commands)) {
    routine <- commands[[length(commands)]][[2L]][[1L]]
    if (!is.list(routine) || !routine$name %in% c("C_par", "C_layout")) {
      break
    }
    commands <- utils::head(commands, -1L)
  }
  if (!length(commands) || identical(commands, .sess_env$interactive_last_plot)) {
    return()
  }
  .sess_env$interactive_last_plot <- commands
  .sess_env$latest_plot_record <- record
  plot <- handle_plot_latest(list(width = 800L, height = 600L, format = "svglite"))
  if (!is.null(plot$data)) {
    page <- .sess_env$interactive_plot_page
    # par() can change the display list without changing the rendered picture.
    if (
      identical(page, .sess_env$interactive_last_plot_page) &&
        identical(plot$data, .sess_env$interactive_last_plot_data)
    ) {
      return()
    }
    .sess_env$interactive_last_plot_page <- page
    .sess_env$interactive_last_plot_data <- plot$data
    mime <- if (identical(plot$format, "png")) "image/png" else "image/svg+xml"
    .interactive_event(
      "display",
      list(
        kind = "image",
        data = plot$data,
        mime = mime,
        displayId = paste("static", .sess_env$interactive_id, page, sep = "-")
      )
    )
  }
}

.interactive_table_text <- function(value) {
  file <- tempfile("table-print-")
  on.exit(unlink(file))
  tryCatch(
    {
      # Use the class printer and current R options. A file bounds the amount we
      # retain in memory even when a custom printer produces a very large table.
      # Binary output keeps notebook newlines portable on Windows too.
      connection <- file(file, open = "wb")
      tryCatch(utils::capture.output(print(value), file = connection), finally = close(connection))
      limit <- 256L * 1024L
      text <- readChar(file, nchars = limit, useBytes = TRUE)
      if (!length(text)) {
        text <- ""
      }
      text <- iconv(text, to = "UTF-8", sub = "")
      if (file.info(file)$size > limit) {
        text <- paste0(text, "\n[Printed preview truncated at 256 KiB]\n")
      }
      list(printedText = text)
    },
    error = function(e) list(printError = conditionMessage(e))
  )
}

interactive_preview_text <- function(value) {
  prefix <- substr(value, 1L, 1001L)
  long <- !is.na(prefix) & nchar(prefix) > 1000L
  prefix[long] <- paste0(substr(prefix[long], 1L, 1000L), "… [truncated]")
  prefix
}

interactive_cell_preview <- function(value, depth = 0L, budget = new.env(parent = emptyenv())) {
  if (is.null(budget$remaining)) {
    budget$remaining <- 100L
  }
  size <- if (is.null(dim(value))) length(value) else prod(dim(value))
  if (
    size > budget$remaining ||
      depth >= 3L ||
      is.environment(value) ||
      isS4(value) ||
      is.function(value) ||
      (is.list(value) && is.object(value) && !is.data.frame(value) && !inherits(value, "POSIXlt"))
  ) {
    shape <- if (is.null(dim(value))) length(value) else dim(value)
    return(sprintf("<%s [%s]>", class(value)[[1L]], paste(shape, collapse = " x ")))
  }
  budget$remaining <- budget$remaining - max(1L, size)
  if (is.data.frame(value)) {
    value <- value[seq_len(nrow(value)), , drop = FALSE]
    for (i in seq_len(ncol(value))) {
      if (is.list(value[[i]]) && is.null(dim(value[[i]])) && !inherits(value[[i]], "POSIXlt")) {
        value[[i]] <- lapply(
          value[[i]],
          interactive_cell_preview,
          depth = depth + 1L,
          budget = budget
        )
      } else if (is.character(value[[i]])) {
        value[[i]] <- interactive_preview_text(value[[i]])
      }
    }
    return(value)
  }
  if (is.list(value) && !is.object(value)) {
    return(lapply(value, interactive_cell_preview, depth = depth + 1L, budget = budget))
  }
  if (is.character(value)) {
    return(interactive_preview_text(value))
  }
  if (is.complex(value)) {
    formatted <- format(value, trim = TRUE, justify = "none")
    formatted[is.na(value)] <- NA_character_
    return(formatted)
  }
  value
}

.interactive_table_snapshot <- function(value) {
  source_rows <- nrow(value)
  # Bound work before copying or invoking a class printer. Bounding the printed
  # bytes afterwards does not prevent a printer from scanning billions of rows.
  limit <- max(1L, min(1000L, floor(100000 / max(1L, ncol(value)))))
  truncated <- source_rows > limit
  # Row subsetting already allocates independent data.table columns. Calling
  # copy() afterwards also duplicates attributes and objects inside list cells.
  snapshot <- value[seq_len(min(source_rows, limit)), , drop = FALSE]
  if (is.data.frame(snapshot)) {
    for (position in seq_len(ncol(snapshot))) {
      column <- snapshot[[position]]
      if (is.list(column) && is.null(dim(column)) && !inherits(column, "POSIXlt")) {
        snapshot[[position]] <- lapply(column, interactive_cell_preview)
      } else if (is.character(column)) {
        snapshot[[position]] <- interactive_preview_text(column)
      }
    }
  } else if (is.character(snapshot)) {
    snapshot[] <- interactive_preview_text(snapshot)
  }
  list(value = snapshot, source_rows = source_rows, truncated = truncated)
}

# jdv handles back the inline table and list previews ------------------------
#
# Each table or list output holds one registry-free jdv handle (no viewer slot,
# no notifications). The agent sends the descriptor and the first page to the
# extension, which pages, sorts, filters and explores through `jdv_handle_request`
# inspections. Handles are closed when the output is cleared, the registry
# exceeds its bound, or the Interactive bridge stops; jdv also closes
# unreachable handles. Without a supported jdv, R prints the value.

.interactive_handle_limit <- 64L
.interactive_page_bytes <- 256L * 1024L
# Leave 512 KiB for adapter normalization and agent event metadata.
.interactive_preview_bytes <- 1536L * 1024L

.interactive_jdv_usable <- function() {
  .jdv_supported()
}

.interactive_handle_store <- function() {
  if (is.null(.sess_env$interactive_handles)) {
    .sess_env$interactive_handles <- new.env(parent = emptyenv())
    .sess_env$interactive_handle_order <- character()
    .sess_env$interactive_handle_seq <- 0L
  }
  .sess_env$interactive_handles
}

.interactive_handle_close <- function(id) {
  store <- .interactive_handle_store()
  if (is.character(id) && length(id) == 1L && exists(id, envir = store, inherits = FALSE)) {
    entry <- get(id, envir = store, inherits = FALSE)
    rm(list = id, envir = store)
    .sess_env$interactive_handle_order <- setdiff(.sess_env$interactive_handle_order, id)
    try(jdv::jdv_handle_close(entry$handle), silent = TRUE)
  }
  invisible(NULL)
}

.interactive_handle_close_all <- function() {
  for (id in .sess_env$interactive_handle_order) {
    .interactive_handle_close(id)
  }
  invisible(NULL)
}

.interactive_handle_entry <- function(id) {
  store <- .interactive_handle_store()
  if (!is.character(id) || length(id) != 1L || !exists(id, envir = store, inherits = FALSE)) {
    stop("This output's data is no longer available. Run its code again.")
  }
  get(id, envir = store, inherits = FALSE)
}

# Capture `value` and read its descriptor and preview pages. Returns NULL, leaving no
# handle behind, when jdv cannot represent the value; the caller prints it. `printed`
# runs R's printer only once jdv has returned the first page, so that a fallback
# never prints the value twice.
.interactive_handle_preview <- function(value, kind, data = list(), printed = NULL) {
  if (!.interactive_jdv_usable()) {
    return(NULL)
  }
  handle <- NULL
  tryCatch(
    {
      handle <- jdv::jdv_handle(value, mode = "paged")
      descriptor <- jdv::jdv_handle_descriptor(handle, max_bytes = .interactive_page_bytes)
      .interactive_handle_store()
      id <- paste0("h", .sess_env$interactive_handle_seq + 1L)
      page <- if (kind == "table") {
        request <- function(offset) {
          jdv::jdv_handle_request(
            handle,
            "grid/rows",
            list(offset = offset, limit = 20L - offset),
            max_bytes = .interactive_page_bytes
          )
        }
        first <- request(0L)
        if (!is.null(printed)) {
          data <- c(data, printed())
        }
        fits <- function(pages) {
          event <- c(list(kind = kind, handleId = id, descriptor = descriptor, page = pages), data)
          bytes <- nchar(.interactive_event_json("display", event), type = "bytes")
          bytes <= .interactive_preview_bytes
        }
        # Preserve the table and viewer control when the printed fallback is too large.
        if (!fits(character())) {
          data$printedText <- NULL
        }
        pages <- character()
        offset <- 0L
        repeat {
          # R has printed the value by now: a later page that fails only shortens the preview.
          next_page <- if (offset == 0L) {
            first
          } else {
            tryCatch(request(offset), error = function(e) NULL)
          }
          if (is.null(next_page)) {
            break
          }
          if (!fits(c(pages, next_page))) {
            break
          }
          pages <- c(pages, next_page)
          parsed <- jsonlite::fromJSON(next_page, simplifyVector = FALSE)
          returned <- length(parsed$data$source_row)
          offset <- offset + returned
          if (returned == 0L || offset >= parsed$total || offset >= 20L) break
        }
        pages
      } else {
        jdv::jdv_handle_request(
          handle,
          "object/children",
          list(path = list(), offset = 0L, limit = 200L, attributes = FALSE),
          max_bytes = .interactive_page_bytes
        )
      }
      store <- .interactive_handle_store()
      .sess_env$interactive_handle_seq <- .sess_env$interactive_handle_seq + 1L
      id <- paste0("h", .sess_env$interactive_handle_seq)
      assign(id, list(handle = handle), envir = store)
      .sess_env$interactive_handle_order <- c(.sess_env$interactive_handle_order, id)
      while (length(.sess_env$interactive_handle_order) > .interactive_handle_limit) {
        .interactive_handle_close(.sess_env$interactive_handle_order[[1L]])
      }
      c(list(handleId = id, descriptor = descriptor, page = page), data)
    },
    error = function(e) {
      if (!is.null(handle)) try(jdv::jdv_handle_close(handle), silent = TRUE)
      NULL
    }
  )
}

handle_jdv_request <- function(params) {
  entry <- .interactive_handle_entry(params$handle_id)
  method <- params$method
  if (!identical(method, "grid/rows") && !identical(method, "object/children")) {
    stop("Unsupported jdv handle method")
  }
  max_bytes <- suppressWarnings(as.integer(params$max_bytes %||% .interactive_page_bytes))
  if (is.na(max_bytes) || max_bytes < 1L) {
    max_bytes <- .interactive_page_bytes
  }
  list(
    json = jdv::jdv_handle_request(
      entry$handle,
      method,
      params$params %||% list(),
      max_bytes = max_bytes
    )
  )
}

handle_jdv_handle_close <- function(params) {
  .interactive_handle_close(params$handle_id)
  TRUE
}

# Register the captured value without invoking R subsetting methods or forcing
# bindings. A temporary child is released even when registration fails; the view
# itself has an independent lifetime.
.jdv_show_handle <- function(handle, path, title_key, address = NULL) {
  .jdv_show_registered(
    function() {
      if (length(path)) {
        handle <- jdv::jdv_handle_open(handle, path, mode = "paged")
        on.exit(jdv::jdv_handle_close(handle), add = TRUE)
      }
      # NULL would reuse the handle's title, hence refresh an unrelated view. The
      # handle API requires an explicit unique title for an untitled independent view.
      title <- if (nzchar(title_key)) title_key else basename(tempfile("Interactive output "))
      jdv::jdv_handle_register(handle, title = title, mode = "paged")
    },
    address
  )
}

# Show the output's value, or the element at `path`, in the Data Viewer panel by
# registering it through the jdv connection. Open failures reach the caller.
handle_jdv_open_viewer <- function(params) {
  entry <- .interactive_handle_entry(params$handle_id)
  title <- params$title
  address <- params$address
  .jdv_show_handle(
    entry$handle,
    params$path %||% list(),
    if (is.character(title) && length(title) == 1L && !is.na(title)) title else "",
    address = if (is.character(address) && length(address) == 1L) address
  )
}

.interactive_rich_value <- function(value) {
  if (.interactive_jdv_usable() && (is.data.frame(value) || is.matrix(value))) {
    snapshot <- .interactive_table_snapshot(value)
    printed <- function() {
      printed <- .interactive_table_text(snapshot$value)
      if (snapshot$truncated && !is.null(printed$printedText)) {
        printed$printedScope <- sprintf(
          "Snapshot: first %s of %s rows",
          format(nrow(snapshot$value), big.mark = ",", scientific = FALSE, trim = TRUE),
          format(snapshot$source_rows, big.mark = ",", scientific = FALSE, trim = TRUE)
        )
        printed$printedText <- paste0(printed$printedText, "\n[", printed$printedScope, "]\n")
      }
      printed
    }
    preview <- .interactive_handle_preview(
      value,
      "table",
      list(sourceRows = snapshot$source_rows),
      printed
    )
    if (!is.null(preview)) {
      .interactive_event("display", c(list(kind = "table"), preview))
      return(TRUE)
    }
    return(FALSE)
  }
  if (is.list(value) && !is.object(value)) {
    preview <- .interactive_handle_preview(value, "list")
    if (!is.null(preview)) {
      .interactive_event(
        "display",
        c(
          list(
            kind = "list",
            handleId = preview$handleId,
            descriptor = preview$descriptor,
            page = preview$page
          ),
          .interactive_table_text(value)
        )
      )
      return(TRUE)
    }
    return(FALSE)
  }
  if (inherits(value, "htmlwidget") && requireNamespace("htmlwidgets", quietly = TRUE)) {
    directory <- tempfile("widget-")
    dir.create(directory)
    file <- file.path(directory, "index.html")
    htmlwidgets::saveWidget(value, file, selfcontained = FALSE)
    .interactive_event("display", list(kind = "html", file = file))
    return(TRUE)
  }
  if (
    inherits(value, c("shiny.tag", "shiny.tag.list", "html")) &&
      requireNamespace("htmltools", quietly = TRUE)
  ) {
    directory <- tempfile("html-")
    dir.create(directory)
    file <- file.path(directory, "index.html")
    htmltools::save_html(value, file)
    .interactive_event("display", list(kind = "html", file = file))
    return(TRUE)
  }
  FALSE
}

#' Publish a rich Interactive output
#'
#' @param x Object to display, or text for an explicit MIME type.
#' @param mime Optional MIME type, such as text/markdown or text/html.
#' @export
display <- function(x, mime = NULL) {
  if (!isTRUE(.sess_env$interactive_connected)) {
    print(x)
  } else if (!is.null(mime)) {
    .interactive_event(
      "display",
      list(kind = "mime", mime = mime, text = paste(as.character(x), collapse = "\n"))
    )
  } else if (!.interactive_rich_value(x)) {
    print(x)
  }
  invisible(x)
}

#' Disconnect the persistent Interactive bridge without terminating R
#'
#' Restores sess runtime hooks without changing the frontend console callbacks.
#' @export
interactive_stop <- function() {
  .sess_env$interactive_stop <- TRUE
  try(.interactive_handle_close_all(), silent = TRUE)
  if (!is.null(.sess_env$interactive_task)) {
    removeTaskCallback(.sess_env$interactive_task)
    .sess_env$interactive_task <- NULL
  }
  .transport_disconnect(silent = TRUE)
  .sess_env$interactive_connected <- FALSE
  .sess_env$interactive_stdout <- NULL
  .sess_env$interactive_stderr <- NULL
  .sess_env$interactive_id <- NULL
  invisible(NULL)
}
