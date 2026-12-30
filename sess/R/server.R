#' Connect to the VS Code IPC server
#'
#' @param endpoint Character. Local named pipe / Unix domain socket endpoint. If NULL, uses
#'   SESS_ENDPOINT, then SESS_DISCOVERY_FILE.
#' @param use_rstudioapi Logical. Enable rstudioapi emulation. Defaults to TRUE.
#' @param plot_backend Plot backend: `auto`, `jgd`, `httpgd`, `standard`, or `native`. NULL also
#'   selects `auto`.
#' @param allow_jgd Logical. Whether the jgd renderer may be selected. Set to `FALSE` when optional
#'   jgd preparation was unavailable.
#' @param attachment_id Optional opaque identifier supplied by an external terminal integration to
#'   correlate this attachment with its preparation. It must be 1-128 ASCII characters from `A-Z`,
#'   `a-z`, `0-9`, `_`, and `-`. It is not an authentication token or an exclusive ownership claim.
#' @param auto_activate Logical. Whether vscode-R should select this attachment automatically.
#'   `FALSE` requires `attachment_id`.
#' @param track_variables Logical or NULL. Whether the data viewer follows the variable passed to
#'   `View()` (R >= 4.6 and jdv). The VS Code extension passes its
#'   `r.session.viewers.trackVariables` setting. `NULL` and `TRUE` both enable tracking.
#'   `options(sess.dataviewer.track)`, when set, takes precedence over this argument.
#' @return
#' Invisibly returns `TRUE` when the IPC connection and runtime startup succeed, or `FALSE` when the
#' IPC endpoint is unavailable.
#' @details
#' When SESS_DISCOVERY_FILE describes the connected endpoint, an unexpected disconnect waits for a
#' replacement endpoint in that file and reconnects with the same runtime options and session
#' identity. A managed R terminal that starts before its editor is ready retries its first discovery
#' connection in the background. A new R process gets its own workspace and session identity. The
#' optional discovery jgdSocket string updates JGD_SOCKET when the resolved backend includes jgd and
#' `allow_jgd` is `TRUE`; an empty string clears it, and an omitted field leaves it unchanged. Set
#' `options(sess.quiet = TRUE)` to suppress the successful connection message.
#' @export
connect <- function(
  endpoint = NULL,
  use_rstudioapi = TRUE,
  plot_backend = c("auto", "jgd", "httpgd", "standard", "native"),
  attachment_id = NULL,
  auto_activate = TRUE,
  allow_jgd = TRUE,
  track_variables = NULL
) {
  if (
    !is.null(attachment_id) &&
      !(is.character(attachment_id) &&
        length(attachment_id) == 1L &&
        !is.na(attachment_id) &&
        grepl("^[A-Za-z0-9_-]{1,128}$", attachment_id, useBytes = TRUE))
  ) {
    stop("attachment_id must be NULL or a 1-128 character ASCII identifier.", call. = FALSE)
  }
  if (!(is.logical(auto_activate) && length(auto_activate) == 1L && !is.na(auto_activate))) {
    stop("auto_activate must be a single non-NA logical value.", call. = FALSE)
  }
  if (!auto_activate && is.null(attachment_id)) {
    stop("auto_activate = FALSE requires attachment_id.", call. = FALSE)
  }
  if (!(is.logical(allow_jgd) && length(allow_jgd) == 1L && !is.na(allow_jgd))) {
    stop("allow_jgd must be a single non-NA logical value.", call. = FALSE)
  }

  plot_backend <- .resolve_plot_backend(plot_backend)
  # Invalidate poll callbacks and restore a previous runtime before reconnecting.
  .transport_disconnect(silent = TRUE, preserve_plots = TRUE)
  # Metadata belongs to this connect call, not to the R process. In particular,
  # a later native attach must not inherit an external terminal's identity.
  .sess_env$attachment_id <- attachment_id
  .sess_env$track_variables <- !isFALSE(track_variables)
  .sess_env$auto_activate <- auto_activate
  .sess_env$con <- NULL
  .sess_env$pending_responses <- list()
  .sess_env$read_buffer <- ""

  # TMPDIR can be relative. Anchor session files before R changes its working directory.
  session_dir <- file.path(tempdir(), "sess")
  dir.create(session_dir, showWarnings = FALSE, recursive = TRUE)
  .sess_env$tempdir <- normalizePath(session_dir, "/", mustWork = TRUE)

  .sess_env$latest_plot_path <- file.path(.sess_env$tempdir, "sess_plot.png")

  discovery_file <- Sys.getenv("SESS_DISCOVERY_FILE")
  registration <- getOption("vscodeR.terminalStartup")
  managed_startup <- is.null(endpoint) &&
    !nzchar(Sys.getenv("SESS_ENDPOINT")) &&
    nzchar(discovery_file) &&
    is.list(registration) &&
    identical(registration$pid, Sys.getpid()) &&
    identical(registration$file, paste0(discovery_file, ".startup")) &&
    is.function(registration$run)
  # Only follow discovery if it describes this connection, including explicit
  # endpoints from the generated attach script. Never redirect an unrelated client.
  discovery <- if (nzchar(discovery_file)) .read_discovery(discovery_file) else NULL
  endpoint <- if (managed_startup) discovery$endpoint %||% "" else .resolve_endpoint(endpoint)
  reconnect_settings <- NULL
  if (managed_startup || (!is.null(discovery) && identical(discovery$endpoint, endpoint))) {
    .configure_discovery_jgd(discovery, allow_jgd && plot_backend %in% c("auto", "jgd"))
    reconnect_settings <- list(
      path = discovery_file,
      # The first handshake can lose its socket during the attach write or poll.
      # Until startup succeeds, even the same endpoint is eligible for retry.
      endpoint = NULL,
      startup_run = if (managed_startup) registration$run,
      options = list(
        use_rstudioapi = use_rstudioapi,
        plot_backend = plot_backend,
        attachment_id = attachment_id,
        auto_activate = auto_activate,
        allow_jgd = allow_jgd,
        track_variables = track_variables
      )
    )
  }

  rejected <- FALSE
  retry_startup <- function() {
    if (managed_startup) {
      message("[sess] Waiting for VS Code to accept the terminal connection.")
      .schedule_reconnect(reconnect_settings)
    }
    invisible(FALSE)
  }
  if (!nzchar(endpoint)) {
    if (!managed_startup) {
      warning("[sess] Connection info not available. Cannot connect to VS Code.")
    }
    return(retry_startup())
  }
  discovery_endpoint <- endpoint

  # processx uses the \\?\pipe\ namespace on Windows.
  # Normalize \\.\pipe\* paths from Node.js to improve compatibility.
  if (.Platform$OS.type == "windows") {
    if (startsWith(endpoint, "\\\\.\\pipe\\")) {
      endpoint <- sub("^\\\\\\\\\\.\\\\pipe\\\\", "\\\\\\\\?\\\\pipe\\\\", endpoint)
    }
  }

  # An automatic reconnect prints from later while the prompt is already shown,
  # and the console does not redraw it. Startup and console calls to connect()
  # are followed by the frontend's own prompt.
  print_async_msg <- function(msg) {
    redraw <- !is.null(.sess_env$reconnecting) && interactive()
    prompt <- if (redraw) getOption("prompt") else ""
    cat(sprintf("\r%s\n\n%s", msg, prompt))
  }

  do_connect <- function() {
    con <- tryCatch(
      processx::conn_connect_unix_socket(endpoint, encoding = ""),
      error = function(e) {
        if (!managed_startup && !identical(.sess_env$reconnecting, "startup")) {
          print_async_msg(sprintf("[sess] Failed to connect to IPC endpoint: %s", e$message))
        }
        NULL
      }
    )
    if (is.null(con)) {
      return(FALSE)
    }

    .sess_env$con <- con
    generation <- .sess_env$transport_generation
    .sess_env$attaching_generation <- generation
    current <- function() {
      identical(.sess_env$con, con) && identical(.sess_env$transport_generation, generation)
    }
    success <- FALSE
    on.exit({
      if (!success && current()) {
        .transport_disconnect(silent = TRUE, preserve_plots = TRUE)
      }
    })

    id <- basename(tempfile("attach_", tmpdir = .sess_env$tempdir))
    if (
      !ipc_write(
        list(jsonrpc = "2.0", id = id, method = "attach", params = .session_attach_metadata()),
        disconnect_on_error = FALSE
      )
    ) {
      return(FALSE)
    }
    acknowledgement <- .await_attach(con, id)
    if (!identical(acknowledgement$status, "accepted")) {
      rejected <<- identical(acknowledgement$status, "rejected")
      if (rejected) {
        print_async_msg(paste0(
          "[sess] VS Code rejected the session attachment: ",
          acknowledgement$message
        ))
        signalCondition(structure(
          list(message = acknowledgement$message),
          class = c("sess_attach_rejected", "condition")
        ))
      } else if (!identical(.sess_env$reconnecting, "startup")) {
        print_async_msg(paste0("[sess] ", acknowledgement$message))
      }
      return(FALSE)
    }

    .set_jdv_route(acknowledgement$jdv)
    if (is.na(use_rstudioapi)) {
      use_rstudioapi <- TRUE
    }
    tryCatch(
      runtime_start(
        use_rstudioapi = use_rstudioapi,
        plot_backend = plot_backend,
        allow_jgd = allow_jgd
      ),
      error = function(e) {
        phase <- .sess_env$runtime_start_phase
        error_call <- conditionCall(e)
        call_text <- if (is.null(error_call)) {
          ""
        } else {
          paste(deparse(error_call), collapse = " ")
        }
        call_suffix <- if (nzchar(call_text)) {
          paste0(" (", call_text, ")")
        } else {
          ""
        }
        message(
          "[sess] Runtime startup failed during ",
          phase,
          ": ",
          conditionMessage(e),
          call_suffix
        )
        stop(e)
      },
      finally = {
        .sess_env$runtime_start_phase <- NULL
      }
    )
    if (!current()) {
      return(FALSE)
    }
    .sess_env$read_buffer <- acknowledgement$tail
    poll_connection(generation, acknowledgement$lines)
    if (!current()) {
      return(FALSE)
    }
    .sess_env$attaching_generation <- NULL
    if (is.null(.sess_env$reconnecting) && !is.null(reconnect_settings)) {
      reconnect_settings$endpoint <- discovery_endpoint
      reconnect_settings$startup_run <- NULL
      .sess_env$reconnect <- reconnect_settings
    }
    success <- TRUE
    if (!isTRUE(getOption("sess.quiet"))) {
      print_async_msg("[sess] Connected to VS Code")
    }
    invisible(TRUE)
  }
  attached <- if (managed_startup && !identical(registration$endpoint, discovery_endpoint)) {
    # Publish readiness for the actual endpoint, superseding the saved attempt.
    .reconnect_with_startup(discovery_endpoint, do_connect)
  } else {
    do_connect()
  }
  if (!isTRUE(attached) && !rejected) {
    return(retry_startup())
  }
  invisible(isTRUE(attached))
}

# Resolve the direct argument, environment variables, then discovery data.
.resolve_endpoint <- function(
  endpoint = NULL,
  env_endpoint = Sys.getenv("SESS_ENDPOINT"),
  env_discovery_file = Sys.getenv("SESS_DISCOVERY_FILE")
) {
  if (!is.null(endpoint) && length(endpoint) == 1L && !is.na(endpoint) && nzchar(endpoint)) {
    return(endpoint)
  }
  if (length(env_endpoint) == 1L && !is.na(env_endpoint) && nzchar(env_endpoint)) {
    return(env_endpoint)
  }

  # An explicit discovery path is authoritative. If it is missing or
  # incompatible, do not connect using a stale endpoint.
  if (
    length(env_discovery_file) == 1L && !is.na(env_discovery_file) && nzchar(env_discovery_file)
  ) {
    return(.read_discovery_endpoint(env_discovery_file, warn = TRUE))
  }
  ""
}

.read_discovery_endpoint <- function(path, warn = FALSE) {
  discovery <- .read_discovery(path, warn)
  if (is.null(discovery)) {
    return(if (warn) "" else NULL)
  }
  discovery$endpoint
}

.read_discovery <- function(path, warn = FALSE) {
  warn_problem <- function(message) {
    if (isTRUE(warn)) warning("[sess] ", message, call. = FALSE)
    NULL
  }
  is_endpoint <- function(value) {
    is.character(value) && length(value) == 1L && !is.na(value) && nzchar(value)
  }
  if (!file.exists(path)) {
    if (isTRUE(warn)) {
      return(warn_problem(sprintf(
        paste0(
          "Session discovery file '%s' does not exist. ",
          "Check SESS_DISCOVERY_FILE or restart the R terminal."
        ),
        path
      )))
    }
    return(NULL)
  }

  tryCatch(
    {
      cfg <- jsonlite::fromJSON(readLines(path, warn = FALSE), simplifyVector = FALSE)
      if (!is.list(cfg)) {
        return(warn_problem(sprintf(
          "Invalid session discovery data in '%s'; expected a JSON object.",
          path
        )))
      }

      if (is.null(cfg$version)) {
        return(warn_problem(sprintf(
          paste0(
            "Session discovery file '%s' has no supported schema version; ",
            "expected version 1 with an endpoint field."
          ),
          path
        )))
      }

      version <- cfg$version
      if (!identical(version, 1L)) {
        return(warn_problem(sprintf(
          paste0(
            "Unsupported session discovery version '%s' in '%s'; ",
            "update vscode-R or use a version 1 discovery file."
          ),
          paste(cfg$version, collapse = ", "),
          path
        )))
      }

      value <- cfg$endpoint
      if (!is_endpoint(value)) {
        return(warn_problem(sprintf(
          "Session discovery file '%s' has no endpoint; check the vscode-R session setup.",
          path
        )))
      }
      if (
        "jgdSocket" %in% names(cfg) &&
          !(is.character(cfg$jgdSocket) && length(cfg$jgdSocket) == 1L && !is.na(cfg$jgdSocket))
      ) {
        return(warn_problem(sprintf(
          "Invalid jgdSocket in session discovery file '%s'; expected a string.",
          path
        )))
      }
      cfg
    },
    error = function(e) {
      warn_problem(sprintf(
        "Could not read session discovery file '%s': %s",
        path,
        conditionMessage(e)
      ))
    }
  )
}

# Discovery configures only the optional JGD renderer, never arbitrary R state.
.configure_discovery_jgd <- function(discovery, jgd_enabled) {
  if (!isTRUE(jgd_enabled) || is.null(discovery$jgdSocket)) {
    return(invisible(NULL))
  }
  if (nzchar(discovery$jgdSocket)) {
    Sys.setenv(JGD_SOCKET = discovery$jgdSocket)
  } else {
    Sys.unsetenv("JGD_SOCKET")
  }
  invisible(NULL)
}

.session_attach_metadata <- function() {
  host <- Sys.info()[["nodename"]]
  if (is.null(host) || is.na(host)) {
    host <- ""
  }
  .jdv_load_available()
  metadata <- list(
    protocol_version = 3L,
    interactive_token = .sess_env$interactive_token,
    sess_version = as.character(utils::packageVersion("sess")),
    jdv = .jdv_supported(),
    session_id = .session_id(),
    host = unname(host),
    version = sprintf("%s.%s", R.version$major, R.version$minor),
    pid = Sys.getpid(),
    tempdir = .sess_env$tempdir,
    wd = getwd(),
    info = list(
      command = commandArgs()[[1L]],
      version = R.version.string,
      start_time = format(Sys.time())
    )
  )
  if (!is.null(.sess_env$attachment_id)) {
    metadata$attachment_id <- .sess_env$attachment_id
    metadata$auto_activate <- .sess_env$auto_activate
  }
  metadata
}

# Wait for a replacement endpoint, keeping the last connected endpoint until
# a retry succeeds. A published endpoint may not yet be accepting connections.
.schedule_reconnect <- function(
  settings,
  generation = .sess_env$transport_generation,
  schedule = later::later,
  delay = 1
) {
  if (is.null(settings)) {
    return(invisible(NULL))
  }
  force(generation)
  pid <- Sys.getpid()
  schedule(
    function() {
      if (
        !identical(pid, Sys.getpid()) ||
          !identical(generation, .sess_env$transport_generation) ||
          !is.null(.sess_env$con)
      ) {
        return(invisible(NULL))
      }
      registration <- getOption("vscodeR.terminalStartup")
      if (
        is.null(settings$endpoint) &&
          (!is.list(registration) ||
            !identical(registration$pid, pid) ||
            !identical(registration$file, paste0(settings$path, ".startup")) ||
            !identical(registration$run, settings$startup_run))
      ) {
        return(invisible(NULL))
      }
      discovery <- .read_discovery(settings$path)
      endpoint <- discovery$endpoint
      if (is.null(endpoint) && is.null(settings$endpoint)) {
        # Wake an editor which started after the discovery file disappeared.
        .reconnect_with_startup(registration$endpoint, function() FALSE)
      }
      if (
        is.character(endpoint) &&
          length(endpoint) == 1L &&
          nzchar(endpoint) &&
          !identical(endpoint, settings$endpoint)
      ) {
        # Read endpoint and renderer from one snapshot, even if the file is
        # replaced again while connect() runs.
        allow_jgd <- settings$options$allow_jgd
        if (is.null(allow_jgd)) {
          allow_jgd <- TRUE
        }
        .configure_discovery_jgd(
          discovery,
          isTRUE(allow_jgd) && settings$options$plot_backend %in% c("auto", "jgd")
        )
        .sess_env$reconnecting <- if (is.null(settings$endpoint)) "startup" else TRUE
        rejected <- FALSE
        attached <- tryCatch(
          .reconnect_with_startup(endpoint, function() {
            withCallingHandlers(
              do.call(connect, c(list(endpoint = endpoint), settings$options)),
              sess_attach_rejected = function(e) rejected <<- TRUE
            )
          }),
          error = function(e) message("[sess] Reconnection failed: ", conditionMessage(e)),
          finally = {
            .sess_env$reconnecting <- NULL
          }
        )
        if (isTRUE(attached)) {
          settings$endpoint <- endpoint
          settings$startup_run <- NULL
          .sess_env$reconnect <- settings
          return(invisible(NULL))
        }
        if (rejected || !is.null(.sess_env$con)) {
          return(invisible(NULL))
        }
      }
      next_delay <- if (is.null(settings$endpoint)) min(delay * 2, 8) else 1
      .schedule_reconnect(settings, .sess_env$transport_generation, schedule, next_delay)
    },
    delay
  )
  invisible(NULL)
}

.reconnect_with_startup <- function(endpoint, setup) {
  registration <- getOption("vscodeR.terminalStartup")
  if (!is.list(registration) || !identical(registration$pid, Sys.getpid())) {
    return(setup())
  }
  if (!is.function(registration$run)) {
    message("[sess] Terminal startup notifier is unavailable; reconnect was skipped.")
    return(invisible(FALSE))
  }
  registration$run(endpoint, setup)
}

.transport_disconnect <- function(silent = FALSE, reconnect = FALSE, preserve_plots = FALSE) {
  con <- .sess_env$con
  settings <- .sess_env$reconnect
  .sess_env$attaching_generation <- NULL
  .sess_env$reconnect <- NULL
  .set_jdv_route(NULL)
  .sess_env$con <- NULL
  .sess_env$transport_generation <- if (is.null(.sess_env$transport_generation)) {
    1L
  } else {
    .sess_env$transport_generation + 1L
  }
  .sess_env$read_buffer <- ""
  .sess_env$pending_responses <- list()

  if (!is.null(con)) {
    try(close(con), silent = TRUE)
  }
  runtime_stop(preserve_plots = reconnect || preserve_plots)
  if (reconnect && !is.null(con)) {
    .schedule_reconnect(settings)
  }
  if (!silent && !is.null(con)) {
    message("[sess] Disconnected from VS Code")
  }
  invisible(NULL)
}

# Startup and reconnect callers own retries until attach has committed.
.transport_lost <- function() {
  .transport_disconnect(
    silent = TRUE,
    reconnect = is.null(.sess_env$attaching_generation),
    preserve_plots = TRUE
  )
}

.transport_empty_read_is_eof <- function(con) {
  # A ready poll can race with a read that finds no bytes. Treat only a
  # connection known to have reached EOF as disconnected; processx documents
  # conn_is_incomplete() as FALSE once no more data can arrive.
  incomplete <- tryCatch(processx::conn_is_incomplete(con), error = function(e) TRUE)
  identical(incomplete, FALSE)
}

# Split complete NDJSON frames from the trailing partial frame.
.split_ipc_frames <- function(tail, chunk) {
  buffer <- paste0(tail, paste0(chunk, collapse = ""))
  parts <- strsplit(buffer, "\n", fixed = TRUE)[[1L]]
  if (!length(parts) || endsWith(buffer, "\n")) {
    return(list(lines = parts, tail = ""))
  }
  list(lines = parts[-length(parts)], tail = parts[[length(parts)]])
}

.attach_timeout <- 5

.ipc_json_object <- function(value) {
  is.list(value) && !is.null(names(value))
}

.ipc_json_string <- function(value) {
  is.character(value) && length(value) == 1L && !is.na(value) && nzchar(value)
}

.valid_attach_result <- function(result) {
  if (!.ipc_json_object(result) || !"jdv" %in% names(result)) {
    return(FALSE)
  }
  jdv <- result[["jdv"]]
  if (is.null(jdv)) {
    return(TRUE)
  }
  if (!.ipc_json_object(jdv)) {
    return(FALSE)
  }
  fields <- intersect(names(jdv), c("address", "unavailable"))
  if (identical(fields, "address")) {
    return(.ipc_json_string(jdv[["address"]]))
  }
  unavailable <- jdv[["unavailable"]]
  identical(fields, "unavailable") &&
    .ipc_json_object(unavailable) &&
    identical(unavailable[["code"]], "listener_failed") &&
    .ipc_json_string(unavailable[["message"]])
}

.await_attach <- function(con, id, timeout = .attach_timeout) {
  deadline <- proc.time()[["elapsed"]] + timeout
  lines <- character()
  tail <- ""
  failed <- function(message) {
    list(status = "failed", message = message)
  }
  closed <- function() {
    failed("IPC connection closed before VS Code acknowledged the session attachment.")
  }
  repeat {
    remaining <- deadline - proc.time()[["elapsed"]]
    if (remaining <= 0) {
      return(failed("Timed out waiting for VS Code to acknowledge the session attachment."))
    }
    ready <- tryCatch(
      processx::poll(list(con), as.integer(ceiling(remaining * 1000))),
      error = function(e) "error"
    )
    if (length(ready) && ready[[1L]] %in% c("closed", "error")) {
      return(closed())
    }
    if (!length(ready) || !identical(ready[[1L]], "ready")) {
      next
    }
    chunk <- tryCatch(processx::conn_read_chars(con), error = function(e) NULL)
    if (is.null(chunk) || (!any(nzchar(chunk)) && .transport_empty_read_is_eof(con))) {
      return(closed())
    }
    frames <- .split_ipc_frames(tail, chunk)
    tail <- frames$tail
    for (i in seq_along(frames$lines)) {
      line <- frames$lines[[i]]
      reply <- tryCatch(jsonlite::fromJSON(line, simplifyVector = FALSE), error = function(e) NULL)
      if (!.ipc_json_object(reply) || !identical(reply[["id"]], id) || "method" %in% names(reply)) {
        lines <- c(lines, line)
        next
      }
      fields <- intersect(names(reply), c("result", "error"))
      if (identical(reply[["jsonrpc"]], "2.0")) {
        if (identical(fields, "result") && .valid_attach_result(reply[["result"]])) {
          return(list(
            status = "accepted",
            jdv = reply[["result"]][["jdv"]],
            lines = c(lines, frames$lines[-seq_len(i)]),
            tail = tail
          ))
        }
        error <- reply[["error"]]
        if (
          identical(fields, "error") &&
            .ipc_json_object(error) &&
            is.numeric(error[["code"]]) &&
            length(error[["code"]]) == 1L &&
            is.finite(error[["code"]]) &&
            error[["code"]] == trunc(error[["code"]]) &&
            .ipc_json_string(error[["message"]])
        ) {
          return(list(status = "rejected", message = error[["message"]]))
        }
      }
      return(failed("VS Code sent an invalid session attachment acknowledgement."))
    }
  }
}

# Both the terminal attach reply and Interactive route updates feed the next open.
.set_jdv_route <- function(jdv) {
  if (is.list(jdv) && !is.null(jdv[["view_kinds"]])) {
    jdv[["view_kinds"]] <- .jdv_route_view_kinds(jdv[["view_kinds"]])
  }
  .sess_env$attach_jdv <- jdv
}

# The view kinds that the host at the route's address displays, as jdv_connect()
# takes them, or NULL when the host declared none or the declaration is
# malformed. jdv sends a newer kind, such as object views, only to a host that
# declares it, since older hosts reject it; jdv requires "grid" and "tree".
.jdv_route_view_kinds <- function(kinds) {
  if (is.character(kinds)) {
    kinds <- as.list(kinds)
  }
  # A JSON object arrives as a named list.
  if (
    !is.list(kinds) ||
      !is.null(names(kinds)) ||
      !length(kinds) ||
      !all(vapply(kinds, .ipc_json_string, logical(1L)))
  ) {
    return(NULL)
  }
  kinds <- unique(unlist(kinds, use.names = FALSE))
  if (!all(c("grid", "tree") %in% kinds)) {
    return(NULL)
  }
  kinds
}

#' Poll the IPC connection for incoming messages (internal)
#'
#' Runs as a recurring later callback; dispatches NDJSON messages from vscode.
#' @keywords internal
poll_connection <- function(generation = .sess_env$transport_generation, pending = character()) {
  if (
    isTRUE(.sess_env$interactive_connected) && !identical(.sess_env$interactive_pid, Sys.getpid())
  ) {
    return()
  }
  con <- .sess_env$con
  current <- function() {
    !is.null(con) &&
      identical(con, .sess_env$con) &&
      identical(generation, .sess_env$transport_generation)
  }
  dispatch <- function(lines) {
    for (line in lines) {
      if (!current()) {
        break
      }
      line <- trimws(line)
      if (nzchar(line)) {
        tryCatch(
          dispatch_message(line),
          error = function(e) warning("[sess] Error dispatching message: ", e$message)
        )
      }
    }
  }

  dispatch(pending)
  if (!current()) {
    return()
  }
  ready <- tryCatch(processx::poll(list(con), 0L), error = function(e) "error")
  if (length(ready) && identical(ready[[1L]], "ready")) {
    chunk <- tryCatch(processx::conn_read_chars(con), error = function(e) NULL)
    if (is.null(chunk) || (!any(nzchar(chunk)) && .transport_empty_read_is_eof(con))) {
      .transport_lost()
      return()
    }
    frames <- .split_ipc_frames(.sess_env$read_buffer, chunk)
    .sess_env$read_buffer <- frames$tail
    dispatch(frames$lines)
  } else if (length(ready) && ready[[1L]] %in% c("closed", "error")) {
    .transport_lost()
    return()
  }
  if (current()) {
    later::later(function() poll_connection(generation), 0.01)
    # Two frames mean that later called this at the prompt, not while a command runs.
    # This comes last, so that an error or interrupt in it cannot end the polling.
    if (sys.nframe() == 2L && is.function(.sess_env$check_plot)) {
      .sess_env$check_plot()
    }
  }
}

#' Dispatch a single NDJSON line as a JSON-RPC message (internal)
#' @keywords internal
dispatch_message <- function(line) {
  payload <- tryCatch(jsonlite::fromJSON(line, simplifyVector = FALSE), error = function(e) NULL)
  if (is.null(payload)) {
    return(invisible(NULL))
  }

  has_id <- !is.null(payload$id)
  has_method <- !is.null(payload$method)

  if (has_id && !has_method) {
    # Response to a request we sent
    key <- as.character(payload$id)
    if (!is.null(payload$result)) {
      .sess_env$pending_responses[[key]] <- payload$result
    } else if (!is.null(payload$error)) {
      .sess_env$pending_responses[[key]] <- structure(payload$error, class = "json_rpc_error")
    }
  } else if (has_method && has_id) {
    # Request from vscode → R must reply
    handlers <- c(
      list(
        "interactive_stop" = function(p) {
          interactive_stop()
          TRUE
        },
        "hover" = function(p) handle_hover(p$expr),
        "completion" = function(p) handle_complete(p$expr, p$trigger),
        "plot_latest" = function(p) handle_plot_latest(p),
        "jdv_route" = function(p) {
          if (!is.null(p$address) && !.ipc_json_string(p$address)) {
            stop("Invalid jdv listener address")
          }
          if (!is.numeric(p$revision) || length(p$revision) != 1L || is.na(p$revision)) {
            stop("Invalid jdv route revision")
          }
          .set_jdv_route(list(
            address = p$address,
            revision = p$revision,
            view_kinds = p[["view_kinds"]]
          ))
          TRUE
        },
        "jdv_handle_request" = function(p) handle_jdv_request(p),
        "jdv_handle_close" = function(p) handle_jdv_handle_close(p),
        "jdv_open_viewer" = function(p) handle_jdv_open_viewer(p)
      ),
      inspection_handlers()
    )

    if (payload$method %in% names(handlers)) {
      # rpc_send() must not wait for a reply while a handler runs: the poll that
      # would read it is scheduled only after this dispatch returns.
      answering <- .sess_env$answering_request
      .sess_env$answering_request <- TRUE
      on.exit(.sess_env$answering_request <- answering, add = TRUE)
      tryCatch(
        {
          res <- handlers[[payload$method]](payload$params)
          rpc_reply(payload$id, result = res)
        },
        error = function(e) {
          rpc_reply(payload$id, error = list(code = -32603L, message = conditionMessage(e)))
          warning(sprintf("[sess] Error in handler for '%s': %s", payload$method, e$message))
        },
        interrupt = function(e) {
          # Return a terminal reply without unwinding poll_connection(), which
          # must reschedule itself and dispatch the remaining buffered requests.
          rpc_reply(payload$id, error = list(code = -32000L, message = "R request interrupted"))
        }
      )
    } else {
      rpc_reply(payload$id, error = list(code = -32601L, message = "Method not found"))
    }
  }
  # has_method && !has_id: unsolicited notification from vscode — ignore gracefully
  invisible(NULL)
}

#' Send a JSON-RPC reply to a request (internal)
#' @keywords internal
rpc_reply <- function(id, result = NULL, error = NULL) {
  msg <- list(jsonrpc = "2.0", id = id)
  if (!is.null(error)) {
    msg$error <- error
  } else {
    msg$result <- result
  }
  ipc_write(msg)
}
