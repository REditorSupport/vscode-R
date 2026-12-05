.resolve_plot_backend <- function(plot_backend) {
  if (is.null(plot_backend)) {
    return("auto")
  }
  match.arg(plot_backend, c("auto", "jgd", "httpgd", "standard", "native"))
}

.select_plot_backend <- function(plot_backend, has_httpgd, has_jgd) {
  if (plot_backend == "native") {
    return("native")
  }
  if (plot_backend %in% c("auto", "jgd") && has_jgd) {
    return("jgd")
  }
  if (plot_backend %in% c("auto", "httpgd") && has_httpgd) return("httpgd")
  "standard"
}

.install_httpgd_device_hook <- function() {
  open_device <- httpgd::hgd
  open <- function(owned, ...) {
    result <- open_device(...)
    if (owned) {
      .runtime_track_device()
    } else {
      # Explicit devices belong to the caller. Retire any factory registration
      # whose device number was reused, without taking ownership of the new one.
      id <- unname(grDevices::dev.cur())
      state <- .runtime_state()
      state$devices <- Filter(function(entry) entry$id != id, state$devices)
    }
    # Register before notifying: a failed write may stop the runtime immediately.
    notify_client("httpgd", list(url = httpgd::hgd_url()))
    invisible(result)
  }
  .runtime_rebind("hgd", function(...) open(FALSE, ...), ns = "httpgd")
  function(...) open(TRUE, silent = TRUE)
}

# Send runtime notifications after task callbacks return, so transport failure
# cannot remove the currently executing task callback during runtime cleanup.
.defer_runtime_notification <- function(method, schedule = later::later) {
  if (!isTRUE(.runtime_state()$active)) {
    return(FALSE)
  }
  force(method)
  generation <- .sess_env$transport_generation
  schedule(
    function() {
      if (
        !isTRUE(.runtime_state()$active) || !identical(generation, .sess_env$transport_generation)
      ) {
        return(invisible(NULL))
      }
      notify_client(method)
    },
    0
  )
  TRUE
}

.workspace_update_task_callback <- function(..., schedule = later::later) {
  # An attached arf terminal can edit the same object outside Interactive cells.
  .sess_env$dataview_revision <- (.sess_env$dataview_revision %||% 0) + 1
  .defer_runtime_notification("workspace_updated", schedule)
}

#' Start the VS Code runtime integration (internal)
#'
#' @param allow_jgd Logical. Whether the jgd renderer may be selected.
#'
#' @keywords internal
runtime_start <- function(
  use_rstudioapi = TRUE,
  plot_backend = c("auto", "jgd", "httpgd", "standard", "native"),
  allow_jgd = TRUE
) {
  plot_backend <- match.arg(plot_backend)
  if (!(is.logical(allow_jgd) && length(allow_jgd) == 1L && !is.na(allow_jgd))) {
    stop("allow_jgd must be a single non-NA logical value.", call. = FALSE)
  }
  .sess_env$runtime_start_phase <- "initialize"
  state <- .runtime_state()
  if (isTRUE(state$active)) {
    .sess_env$runtime_start_phase <- "previous-runtime-stop"
    runtime_stop()
  }
  if (isTRUE(state$preserved_plots) && !identical(state$plot_backend, plot_backend)) {
    runtime_stop()
  }
  state <- .runtime_state()
  state$devices <- Filter(.runtime_device_is_live, state$devices)
  state$plot_backend <- plot_backend
  state$active <- TRUE
  completed <- FALSE
  on.exit(
    {
      if (!completed) {
        try(runtime_stop(), silent = TRUE)
      } else {
        .sess_env$runtime_start_phase <- NULL
      }
    },
    add = TRUE
  )

  # 1. Override View() to serve table data via paged RPC.
  .sess_env$runtime_start_phase <- "view"
  if (is.null(.sess_env$dataview_registry)) {
    .runtime_set_field("dataview_registry", new.env(parent = emptyenv()))
  }

  show_dataview <- function(x, title = deparse(substitute(x))) {
    # Capture the root before forcing x so View(x$a) shares the viewer for x.
    original_expression <- substitute(x)
    expression <- original_expression
    while (
      is.call(expression) &&
        is.symbol(expression[[1L]]) &&
        as.character(expression[[1L]]) %in% c("$", "[[", "@")
    ) {
      expression <- expression[[2L]]
    }
    owner <- .sess_env$view_owner
    if (is.null(owner) && missing(title) && is.symbol(expression)) {
      owner <- as.character(expression)
    }
    force(title)
    # jdv needs a listener to open views at, so without a route View() neither
    # loads nor offers to install it.
    jdv_enabled <- !identical(getOption("sess.dataviewer", "auto"), "sess") &&
      !is.null(.jdv_route_address())
    prepare <- if (jdv_enabled) tryCatch(.jdv_tool_preparer(), error = function(e) NULL)
    # Installation eligibility depends on the evaluated value. After forcing x,
    # base R cannot distinguish an ordinary binding from a promise this call
    # forced. A compatible jdv that is already installed is loaded to inspect
    # the binding before forcing x, but the View() that installs jdv skips
    # tracking.
    binding <- if (jdv_enabled) {
      .jdv_track_binding(original_expression, parent.frame(), prepare)
    }
    view_type <- if (dataview_is_table(x)) {
      "table"
    } else if (listview_supported(x)) {
      "list"
    } else {
      "object"
    }
    title_key <- paste(as.character(title), collapse = "\n")
    arrow <- .jdv_is_arrow(x)
    # Load or install jdv only after the value passes the Arrow eligibility
    # check, and while there is still a listener: evaluating x can take a while.
    if (
      (view_type %in% c("table", "list") || arrow) &&
        jdv_enabled &&
        !is.null(.jdv_route_address()) &&
        (!arrow || requireNamespace("nanoarrow", quietly = TRUE))
    ) {
      can_install <- is.null(.sess_env$view_owner) &&
        !isTRUE(.sess_env$answering_request)
      if (
        .jdv_supported(prepare = prepare) ||
          (can_install && .jdv_supported(install = TRUE, prepare = prepare))
      ) {
        if (.jdv_show(x, title_key, if (!arrow) binding)) {
          return(invisible(NULL))
        }
      } else if (can_install) {
        message(
          "Could not use a compatible jdv. Install jdv in a library visible to this R session and try again."
        )
      }
    }
    # Explicit View() in Interactive should open the normal data viewer when
    # jdv is available. Inline rich output remains the fallback when it is not.
    if (
      is.null(.sess_env$view_owner) &&
        isTRUE(.sess_env$interactive_connected) &&
        .interactive_rich_value(x)
    ) {
      return(invisible(NULL))
    }
    owner <- owner %||% title_key
    registry_key <- paste0(view_type, ":", owner)
    dataview_registry <- .sess_env$dataview_registry
    view_id <- if (
      nzchar(title_key) && exists(registry_key, envir = dataview_registry, inherits = FALSE)
    ) {
      get(registry_key, envir = dataview_registry, inherits = FALSE)
    } else {
      id <- dataview_new_id()
      if (nzchar(title_key)) {
        assign(registry_key, id, envir = dataview_registry)
      }
      id
    }

    if (view_type == "table") {
      registration <- dataview_register(x, view_id = view_id)

      notify_client(
        "dataview",
        list(
          title = title,
          source = "table",
          type = "json",
          view_id = registration$view_id,
          state_generation = registration$state_generation
        )
      )
    } else if (view_type == "list") {
      context <- .sess_env$listview_context
      if (is.null(context) && missing(title)) {
        context <- listview_expression_context(original_expression, parent.frame(), owner, x)
      }
      root <- if (is.null(context)) listview_state(x, title_key, owner) else context$root
      navigation <- if (is.null(context)) {
        listview_navigation(listview_location(root))
      } else {
        context$navigation
      }
      root <- dataview_set_state(view_id, root)
      notify_client(
        "dataview",
        list(
          title = title,
          source = view_type,
          type = "json",
          view_id = view_id,
          state_generation = root$state_generation,
          navigation = navigation
        )
      )
    } else {
      code <- if (is.primitive(x)) utils::capture.output(print(x)) else deparse(x)
      file_path <- .sess_env$dataviews[[view_id]]$file %||%
        tempfile(tmpdir = .sess_env$tempdir, fileext = ".R")
      writeLines(code, file_path)
      .sess_env$dataviews[[view_id]] <- list(type = "object", file = file_path)
      notify_client(
        "dataview",
        list(title = title, file = file_path, source = "object", type = "R")
      )
    }
  }
  .runtime_rebind("View", show_dataview, ns = "utils")

  # 2. Browser & Webview Options
  .sess_env$runtime_start_phase <- "viewer-options"
  make_viewer <- function(method) {
    function(url, ...) {
      if (!is.character(url)) {
        real_url <- NULL
        temp_viewer <- function(url, ...) {
          real_url <<- url
        }
        op <- options(viewer = temp_viewer, page_viewer = temp_viewer, browser = temp_viewer)
        on.exit(options(op))
        print(url)
        if (is.character(real_url)) {
          url <- real_url
        } else {
          stop("Invalid object")
        }
      }

      url <- sub("^file\\://", "", url)
      if (file.exists(url)) {
        url <- normalizePath(url, "/", mustWork = TRUE)
      }
      notify_client(method, list(url = url))
    }
  }

  .runtime_set_option("browser", make_viewer("browser"))
  .runtime_set_option("viewer", make_viewer("webview"))
  .runtime_set_option("page_viewer", make_viewer("page_viewer"))
  .runtime_set_option("help_type", "html")

  # 3. Help System Interception
  .sess_env$runtime_start_phase <- "help-s3"
  sess_print.help_files_with_topic <- function(x, ...) {
    if (length(x) >= 1 && is.character(x)) {
      file <- x[1]
      pkgname <- basename(dirname(dirname(file)))
      requestPath <- paste0("/library/", pkgname, "/html/", basename(file), ".html")
      notify_client("help", list(requestPath = requestPath))
    } else {
      utils:::print.help_files_with_topic(x, ...)
    }
    invisible(x)
  }
  .runtime_register_s3(
    "print",
    "help_files_with_topic",
    sess_print.help_files_with_topic,
    envir = asNamespace("utils")
  )

  sess_print.hsearch <- function(x, ...) {
    if (length(x) >= 1) {
      requestPath <- paste0("/doc/html/Search?pattern=", tools:::escapeAmpersand(x$pattern))
      notify_client("help", list(requestPath = requestPath))
    } else {
      utils:::print.hsearch(x, ...)
    }
    invisible(x)
  }
  # 4. Plot device: JGD > httpgd > Standard, or no plot integration for native
  .sess_env$runtime_start_phase <- "plot"
  has_jgd <- allow_jgd &&
    plot_backend %in% c("auto", "jgd") &&
    nzchar(Sys.getenv("JGD_SOCKET")) &&
    requireNamespace("jgd", quietly = TRUE)
  # The built-in client requires the 2.x renderer schema, including descr.
  has_httpgd <- plot_backend %in% c("auto", "httpgd") &&
    requireNamespace("httpgd", quietly = TRUE) &&
    package_version(getNamespaceVersion("httpgd")) >= "2.0.1"
  selected_backend <- .select_plot_backend(plot_backend, has_httpgd, has_jgd)
  if (selected_backend == "jgd") {
    open_device <- jgd::jgd
    .runtime_rebind(
      "jgd",
      function(...) {
        result <- open_device(...)
        # Windows defers the renderer welcome until server_info is requested.
        # Cache it while connected so explicit devices can be identified on reload.
        tryCatch(jgd::jgd_server_info(), error = function(e) NULL)
        invisible(result)
      },
      "jgd"
    )
    open_jgd_device <- function(key = NULL, recorded = NULL, previous_device_id = NULL, ...) {
      jgd::jgd(...)
      .runtime_track_device()
      if (is.null(key)) {
        .sess_env$plot_device_sequence <- (.sess_env$plot_device_sequence %||% 0L) + 1L
        key <- as.character(.sess_env$plot_device_sequence)
      }
      devices <- .runtime_state()$devices
      devices[[length(devices)]]$key <- key
      devices[[length(devices)]]$renderer_device_id <- unname(jgd::jgd_server_info()$server_info[
        "deviceId"
      ])
      state$devices <- devices
      # Carry the logical device identity across a new renderer socket. Device
      # numbers and JGD's native counter can change when the device is reopened.
      set_identity <- function(restoring = FALSE) {
        jgd::jgd_frame_ext(jsonlite::toJSON(
          list(
            vscodeR = list(
              sessionId = .session_id(),
              host = unname(Sys.info()[["nodename"]]),
              pid = as.character(Sys.getpid()),
              rVer = sprintf("%s.%s", R.version$major, R.version$minor),
              processExited = FALSE,
              deviceId = key,
              restoring = restoring,
              previousDeviceId = previous_device_id
            )
          ),
          auto_unbox = TRUE
        ))
      }
      set_identity(!is.null(recorded))
      if (!is.null(recorded)) {
        tryCatch(grDevices::replayPlot(recorded), error = function(e) NULL)
        set_identity()
      }
    }
    .runtime_set_option("device", function(...) open_jgd_device())

    # The R process survives reload, but JGD's renderer socket does not. Reopen
    # each retained device and replay its current plot with the same logical ID.
    previous <- grDevices::dev.cur()
    # Freeze eligibility before reopening can reuse a closed registration's number.
    device_entries <- get(".Devices", envir = baseenv())
    retained <- Filter(
      function(entry) .runtime_device_is_live(entry, device_entries),
      .runtime_state()$devices
    )
    # Explicit jgd::jgd() calls bypass our device factory. Recover live devices
    # belonging to VS Code too, leaving other renderers' devices untouched.
    devs <- grDevices::dev.list()
    for (id in devs[names(devs) == "jgd"]) {
      grDevices::dev.set(id)
      info <- tryCatch(jgd::jgd_server_info(), error = function(e) NULL)
      previous_device_id <- unname(info$server_info["deviceId"])
      if (
        length(previous_device_id) != 1L || is.na(previous_device_id) || !nzchar(previous_device_id)
      ) {
        previous_device_id <- NULL
      }
      # An explicit jgd() can reuse a managed device's number without calling
      # our factory. Only the renderer's per-connection ID proves continuity.
      same_device <- vapply(
        retained,
        function(entry) {
          entry$id == id &&
            !is.null(previous_device_id) &&
            identical(entry$renderer_device_id, previous_device_id)
        },
        logical(1)
      )
      if (any(same_device)) {
        next
      }
      retained <- Filter(function(entry) entry$id != id, retained)
      if (identical(info$server_name, "jgd-vscode")) {
        # JGD retains the renderer welcome even after its socket disconnects.
        # Carry its original identity so reconnect preserves the saved history.
        retained[[length(retained) + 1L]] <- list(
          id = unname(id),
          name = "jgd",
          previous_device_id = previous_device_id
        )
      }
    }
    state$devices <- list()
    for (entry in retained) {
      devs <- grDevices::dev.list()
      index <- match(entry$id, devs)
      if (is.na(index) || !identical(names(devs)[[index]], entry$name)) {
        next
      }
      if (!identical(entry$name, "jgd")) {
        .runtime_track_device(entry$id)
        next
      }
      grDevices::dev.set(entry$id)
      # Capture the live size and resolution before closing this device. Explicit
      # jgd() calls may use a different DPI, and the renderer may have resized it.
      size <- grDevices::dev.size("in")
      dpi <- grDevices::dev.size("px")[[1L]] / size[[1L]]
      recorded <- tryCatch(grDevices::recordPlot(), error = function(e) NULL)
      tryCatch(grDevices::dev.off(entry$id), error = function(e) NULL)
      open_jgd_device(
        entry$key,
        recorded,
        entry$previous_device_id,
        width = size[[1L]],
        height = size[[2L]],
        dpi = dpi
      )
      if (identical(unname(previous), entry$id)) previous <- grDevices::dev.cur()
    }
    if (previous %in% grDevices::dev.list()) grDevices::dev.set(previous)
  } else if (selected_backend == "httpgd") {
    # Notify for both explicit and default devices; own only factory devices.
    .runtime_set_option("device", .install_httpgd_device_hook())
  } else if (selected_backend == "standard") {
    # If a specific interactive backend was explicitly requested but is
    # unavailable, warn before silently degrading to the standard viewer.
    # Auto is meant to degrade quietly.
    if (plot_backend %in% c("jgd", "httpgd")) {
      if (plot_backend == "jgd" && !allow_jgd) {
        warning(
          "[sess] Plot backend \"jgd\" was requested but jgd setup was not available. ",
          "Falling back to the standard plot viewer. Check the jgd setup message, ",
          "or change the r.plot.backend setting.",
          call. = FALSE
        )
      } else if (plot_backend == "jgd" && !requireNamespace("jgd", quietly = TRUE)) {
        warning(
          "[sess] Plot backend \"jgd\" was requested but the jgd package ",
          "is not installed. Falling back to the standard plot viewer. ",
          "Install jgd, or change the r.plot.backend setting.",
          call. = FALSE
        )
      } else if (plot_backend == "jgd") {
        warning(
          "[sess] Plot backend \"jgd\" was requested but no renderer ",
          "connection is available. Falling back to the standard plot ",
          "viewer.",
          call. = FALSE
        )
      } else if (plot_backend == "httpgd") {
        warning(
          "[sess] Plot backend \"httpgd\" requires httpgd >= 2.0.1. ",
          "Falling back to the standard plot viewer. ",
          "Install or update httpgd, or change the r.plot.backend setting.",
          call. = FALSE
        )
      }
    }

    # Default to static plot capturing (Re-implementation based on legacy plot handler)
    plot_file <- .sess_env$latest_plot_path
    file.create(plot_file, showWarnings = FALSE)

    plot_updated <- FALSE
    last_plot_record_length <- 0

    check_null_dev <- function() {
      cur <- grDevices::dev.cur()
      id <- getOption("sess.null_dev")
      !is.null(id) &&
        cur == id &&
        any(vapply(
          state$devices,
          function(entry) entry$id == id && .runtime_device_is_live(entry),
          logical(1)
        ))
    }

    new_plot <- function() {
      if (check_null_dev()) {
        plot_updated <<- TRUE
      }
    }

    .runtime_set_option("device", function(...) {
      grDevices::pdf(NULL, width = 7, height = 7, bg = "white")
      .runtime_track_device()
      .runtime_set_option("sess.null_dev", grDevices::dev.cur())
      grDevices::dev.control(displaylist = "enable")
    })

    update_plot <- function(..., notify = TRUE) {
      tryCatch(
        {
          if (check_null_dev()) {
            # Only record if we are reasonably sure there is something to record
            # and we are on the null device.
            record <- grDevices::recordPlot()
            if (length(record[[1L]])) {
              curr_length <- length(record[[1L]])
              if (plot_updated || curr_length != last_plot_record_length) {
                plot_updated <<- FALSE
                last_plot_record_length <<- curr_length
                .runtime_set_field("latest_plot_record", record)
                if (notify) .defer_runtime_notification("plot_updated")
              }
            }
          }
        },
        error = function(e) warning("Error in sess update_plot: ", e$message)
      )
      TRUE
    }

    .runtime_set_hook("plot.new", new_plot, "replace")
    .runtime_set_hook("grid.newpage", new_plot, "replace")

    # Reattach refreshes the record without reopening a viewer the user closed.
    update_plot(notify = FALSE)
    .runtime_add_task_callback(function(...) update_plot(...), name = "sess.plot")
  }

  # 5. rstudioapi hooks
  .sess_env$runtime_start_phase <- "rstudioapi"
  if (use_rstudioapi) {
    rstudioapi_hook <- function(...) {
      patch_rstudioapi()
    }
    .runtime_set_hook(packageEvent("rstudioapi", "onLoad"), rstudioapi_hook, action = "append")

    if ("rstudioapi" %in% loadedNamespaces()) {
      patch_rstudioapi()
    }
  }

  # 6. Workspace Update Callback
  .sess_env$runtime_start_phase <- "workspace-callback"
  # This notifies the client whenever a top-level command is completed,
  # suggesting that the Global Environment might have changed.
  .runtime_add_task_callback(.workspace_update_task_callback, name = "sess.workspace")

  completed <- TRUE
  # Announce retained plots only after setup is complete: a failed write
  # can stop the runtime, so no callbacks should be installed after this point.
  if (selected_backend == "standard" && !is.null(.sess_env$latest_plot_record)) {
    notify_client("plot_updated", list(restoring = TRUE))
  } else if (selected_backend == "httpgd") {
    # Discover live servers without adopting their devices. A plain unigd
    # device has no HTTP server and must not prevent the others restoring.
    devs <- grDevices::dev.list()
    for (id in devs[names(devs) %in% c("httpgd", "unigd")]) {
      url <- tryCatch(httpgd::hgd_url(which = id), error = function(e) NULL)
      if (!is.null(url)) {
        notify_client("httpgd", list(url = url, restoring = TRUE))
      }
      if (!isTRUE(state$active)) break
    }
  }
  invisible(NULL)
}
