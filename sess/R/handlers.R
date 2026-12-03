# Handlers for the client Pull Requests (HTTP GET/POST)

capture_str <- function(object, max_level = 0L) {
  paste0(
    utils::capture.output(utils::str(
      object,
      max.level = max_level,
      give.attr = FALSE,
      vec.len = 1L
    )),
    collapse = "\n"
  )
}

try_capture_str <- function(object, max_level = 0L) {
  tryCatch(
    capture_str(object, max_level),
    error = function(e) paste0(class(object), collapse = ", ")
  )
}

workspace_env_names <- function(env) {
  ls(env, sorted = FALSE)
}

workspace_child_count <- function(object) {
  # POSIXlt is list-backed, but [[ returns another date-time, not a child list.
  if (inherits(object, "POSIXlt")) {
    0L
  } else if (is.environment(object)) {
    length(workspace_env_names(object))
  } else if (isS4(object)) {
    length(methods::slotNames(object))
  } else if (typeof(object) %in% c("list", "pairlist")) {
    length(object)
  } else {
    0L
  }
}

# Read structural metadata without invoking arbitrary S3 inspection methods.
# Expensive/custom completion still runs through handle_complete() on demand.
workspace_length <- function(object) {
  if (is.environment(object)) {
    return(length(workspace_env_names(object)))
  }
  if (isS4(object)) {
    return(NULL)
  }
  if (inherits(object, "POSIXlt")) {
    return(length(.subset2(object, 1L)))
  }
  if (is.data.frame(object)) {
    return(length(attr(object, "names", exact = TRUE)))
  }
  if (!is.object(object)) {
    return(length(object))
  }
  dimensions <- attr(object, "dim", exact = TRUE)
  if (!is.null(dimensions)) {
    return(prod(dimensions))
  }
  object_names <- attr(object, "names", exact = TRUE)
  if (!is.null(object_names)) {
    return(length(object_names))
  }
  if (typeof(object) %in% c("closure", "builtin")) {
    return(1L)
  }
  # unclass() can copy an entire classed vector. Check dispatch before using the
  # primitive length instead; unknown custom lengths belong to explicit queries.
  registry <- get(".__S3MethodsTable__.", envir = .BaseNamespaceEnv, inherits = FALSE)
  has_method <- any(vapply(
    paste0("length.", c(class(object), "default")),
    function(method) {
      # exists(mode = "any") does not force active bindings or promises. Treat an
      # ambiguous binding as a method; getS3method's function lookup would force it.
      exists(method, envir = .GlobalEnv, mode = "any", inherits = TRUE) ||
        exists(method, envir = registry, mode = "any", inherits = FALSE)
    },
    logical(1)
  ))
  if (has_method) NULL else length(object)
}

get_workspace_data <- function(revision = NULL) {
  env <- .GlobalEnv
  all_names <- workspace_env_names(env)

  objs <- lapply(all_names, function(name) {
    if (bindingIsActive(name, env)) {
      return(list(
        class = "active_binding",
        type = "active_binding",
        length = 0L,
        str = "(active-binding)",
        has_children = FALSE
      ))
    }

    obj <- env[[name]]
    obj_class <- class(obj)
    obj_type <- typeof(obj)
    obj_length <- workspace_length(obj)
    obj_dim <- if (is.data.frame(obj)) {
      c(.row_names_info(obj, 2L), obj_length)
    } else {
      attr(obj, "dim", exact = TRUE)
    }
    first_class <- if (length(obj_class)) obj_class[[1]] else obj_type
    info <- list(
      class = class(obj),
      type = obj_type,
      length = obj_length,
      str = if (!is.null(obj_dim)) {
        paste0(first_class, ": ", paste(obj_dim, collapse = " x "))
      } else if (obj_type == "environment") {
        "<environment>"
      } else if (obj_type %in% c("closure", "builtin")) {
        trimws(try_capture_str(if (is.object(obj)) unclass(obj) else obj))
      } else if (is.null(obj_length)) {
        first_class
      } else {
        paste0(first_class, ", length ", obj_length)
      },
      has_children = if (is.environment(obj)) {
        obj_length > 0L
      } else if (isS4(obj)) {
        length(methods::slotNames(obj)) > 0L
      } else {
        !inherits(obj, "POSIXlt") &&
          obj_type %in% c("list", "pairlist") &&
          (is.null(obj_length) || obj_length > 0L)
      }
    )
    if (is.null(obj_length)) {
      info$length <- NULL
    }

    obj_names <- if (obj_type %in% c("list", "pairlist")) {
      attr(obj, "names", exact = TRUE)
    } else {
      NULL
    }
    if (length(obj_names)) {
      # Automatic workspace refresh should not serialize millions of list names.
      # Explicit completion and child paging can still inspect the full object.
      info$names <- head(obj_names, 1000L)
    }
    if (isS4(obj)) {
      info$slots <- methods::slotNames(obj)
    }
    if (!is.null(obj_dim)) {
      info$dim <- obj_dim
    }
    info
  })
  names(objs) <- all_names

  snapshot <- list(globalenv = objs, search = search()[-1], loaded_namespaces = loadedNamespaces())
  # Compare metadata after inspecting every binding: reference objects can mutate
  # in place, and R task callbacks do not cover every embedding's evaluation.
  if (!identical(snapshot, .sess_env$workspace_snapshot)) {
    .sess_env$workspace_snapshot <- snapshot
    .sess_env$workspace_revision <- (.sess_env$workspace_revision %||% 0) + 1
  }
  current_revision <- .sess_env$workspace_revision
  if (
    length(revision) == 1L &&
      is.numeric(revision) &&
      is.finite(revision) &&
      identical(as.numeric(revision), current_revision)
  ) {
    return(list(revision = current_revision, unchanged = TRUE))
  }
  c(snapshot, list(revision = current_revision))
}

workspace_object <- function(name, path = list()) {
  object <- get(name, envir = .GlobalEnv, inherits = FALSE)
  for (selector in path) {
    object <- switch(
      selector$kind,
      index = object[[as.integer(selector$value)]],
      name = get(selector$value, envir = object, inherits = FALSE),
      slot = methods::slot(object, selector$value),
      stop("Unknown workspace selector")
    )
  }
  object
}

workspace_child_page_size <- 500L

workspace_child_item <- function(object, str, selector) {
  list(
    str = str,
    class = paste(class(object), collapse = ", "),
    type = typeof(object),
    has_children = workspace_child_count(object) > 0L,
    viewable = TRUE,
    selector = selector
  )
}

workspace_child_label <- function(name, index) {
  if (!is.null(name) && !is.na(name) && nzchar(name)) {
    paste0("$ ", name)
  } else {
    paste0("[[", index, "]]")
  }
}

# Keep one viewer of each type for a workspace root, including its descendants.
workspace_show_view <- function(object, title, owner, context = NULL) {
  previous <- .sess_env$view_owner
  previous_context <- .sess_env$listview_context
  on.exit(
    {
      .sess_env$view_owner <- previous
      .sess_env$listview_context <- previous_context
    },
    add = TRUE
  )
  .sess_env$view_owner <- owner
  .sess_env$listview_context <- context
  utils::View(object, title = title)
  TRUE
}

handle_workspace_view <- function(name, path = list()) {
  root <- listview_state(workspace_object(name), name, name)
  context <- listview_context(root, path)
  workspace_show_view(context$data, context$navigation$title, name, context)
}

# Lists and vectors share one viewer; only their row presentation differs.
listview_supported <- function(object) {
  !dataview_is_table(object) &&
    (is.list(object) ||
      is.pairlist(object) ||
      is.environment(object) ||
      isS4(object) ||
      listview_is_vector(object))
}

listview_is_vector <- function(object) {
  !dataview_is_table(object) && (is.atomic(object) || inherits(object, "POSIXlt"))
}

listview_state <- function(object, title, owner) {
  kind <- if (is.environment(object)) {
    "name"
  } else if (isS4(object)) {
    "slot"
  } else {
    "index"
  }
  list(
    type = "list",
    data = object,
    title = title,
    owner = owner,
    kind = kind,
    names = switch(
      kind,
      name = workspace_env_names(object),
      slot = methods::slotNames(object),
      index = names(object)
    ),
    child_names = new.env(parent = emptyenv())
  )
}

# Resolve workspace selectors once; navigation paths are relative to the retained root.
listview_context <- function(root, selectors, expression_env = NULL) {
  location <- listview_location(
    root,
    selectors,
    resolve_selectors = TRUE,
    expression_env = expression_env
  )
  list(root = root, data = location$data, navigation = listview_navigation(location))
}

# Read a binding without invoking an active binding for a second time.
listview_binding <- function(name, envir) {
  while (!identical(envir, emptyenv()) && !exists(name, envir = envir, inherits = FALSE)) {
    envir <- parent.env(envir)
  }
  if (identical(envir, emptyenv()) || bindingIsActive(name, envir)) {
    return(NULL)
  }
  get(name, envir = envir, inherits = FALSE)
}

# Only known structural extraction can be represented by an index breadcrumb.
listview_structural_extraction <- function(object, operator, envir) {
  if (operator == "@") {
    return(isS4(object))
  }
  if (!is.object(object)) {
    return(TRUE)
  }
  if (isS4(object) || !identical(class(object), "data.frame")) {
    return(FALSE)
  }
  if (
    operator == "$" &&
      !is.null(utils::getS3method("$", "data.frame", optional = TRUE, envir = envir))
  ) {
    return(FALSE)
  }
  # Check both the caller's extraction and the viewer's later indexed traversal.
  all(vapply(
    list(envir, environment(listview_location)),
    function(method_env) {
      identical(
        utils::getS3method("[[", "data.frame", optional = TRUE, envir = method_env),
        base::`[[.data.frame`
      )
    },
    logical(1)
  ))
}

# Direct View(x$a) calls can also start with a complete breadcrumb path.
listview_expression_context <- function(expression, envir, owner, value) {
  tryCatch(
    {
      selectors <- list()
      while (is.call(expression) && length(expression) == 3L && is.symbol(expression[[1L]])) {
        operator <- as.character(expression[[1L]])
        if (!operator %in% c("$", "[[", "@")) {
          return(NULL)
        }
        if (!identical(listview_binding(operator, envir), get(operator, envir = baseenv()))) {
          return(NULL)
        }
        selector <- expression[[3L]]
        if (operator %in% c("$", "@") && is.symbol(selector)) {
          selector <- as.character(selector)
        }
        if (length(selector) != 1L || !(is.character(selector) || is.numeric(selector))) {
          return(NULL)
        }
        selectors <- c(list(list(kind = operator, value = selector)), selectors)
        expression <- expression[[2L]]
      }
      if (!length(selectors) || !is.symbol(expression)) {
        return(NULL)
      }
      name <- as.character(expression)
      object <- listview_binding(name, envir)
      if (is.null(object) || !listview_structural_extraction(object, selectors[[1L]]$kind, envir)) {
        return(NULL)
      }
      root <- listview_state(object, name, owner)
      context <- listview_context(root, selectors, expression_env = envir)
      # Even a safe path is optional: the already-evaluated argument is authoritative.
      if (!identical(context$data, value)) return(NULL)
      context
    },
    error = function(e) NULL
  )
}

listview_navigation <- function(location) {
  list(
    title = location$title,
    path = I(location$path),
    breadcrumbs = I(location$breadcrumbs),
    vector = listview_is_vector(location$data)
  )
}

# `open_view = FALSE` comes from an Interactive window that does not control the
# session: it may move within a list but not open a viewer, which would open at
# the controlling window's jdv listener.
handle_listview_navigate <- function(view_id, path = list(), open_view = TRUE) {
  state <- dataview_get_state(view_id)
  if (!identical(state$type, "list")) {
    stop("Not a list view")
  }
  location <- listview_location(state, path)
  if (dataview_is_table(location$data)) {
    listview_require_open(open_view)
    return(workspace_show_view(location$data, location$title, state$owner %||% state$title))
  }
  if (!listview_supported(location$data)) {
    stop("Not a list view")
  }
  listview_navigation(location)
}

listview_location <- function(
  state,
  path = list(),
  resolve_selectors = FALSE,
  expression_env = NULL
) {
  visited <- integer()
  state$breadcrumbs <- list(list(label = state$title, path = I(list())))
  for (index in path) {
    if (resolve_selectors) {
      if (
        !is.null(expression_env) &&
          !listview_structural_extraction(state$data, index$kind, expression_env)
      ) {
        stop("Cannot reconstruct custom extraction as an index path")
      }
      index <- if (index$kind %in% c("index", "[[") && is.numeric(index$value)) {
        index$value
      } else if (index$kind == "$" && state$kind == "index") {
        pmatch(index$value, state$names, duplicates.ok = TRUE)
      } else {
        match(index$value, state$names)
      }
    }
    child_count <- if (state$kind == "index") length(state$data) else length(state$names)
    if (
      length(index) != 1L ||
        !is.numeric(index) ||
        is.na(index) ||
        index != as.integer(index) ||
        index < 1L ||
        index > child_count
    ) {
      stop("Invalid list item index")
    }
    child_name <- if (is.null(state$names)) NULL else state$names[[index]]
    if (
      state$kind == "name" &&
        (!exists(child_name, envir = state$data, inherits = FALSE) ||
          bindingIsActive(child_name, state$data))
    ) {
      stop("List item is unavailable")
    }
    child <- switch(
      state$kind,
      name = get(child_name, envir = state$data, inherits = FALSE),
      slot = methods::slot(state$data, child_name),
      index = state$data[[index]]
    )
    state$title <- if (state$kind == "slot") {
      paste0(state$title, "@", child_name)
    } else if (!is.null(child_name) && !is.na(child_name) && nzchar(child_name)) {
      paste0(state$title, "$", child_name)
    } else {
      paste0(state$title, "[[", index, "]]")
    }
    state$data <- child
    state$kind <- if (is.environment(child)) {
      "name"
    } else if (isS4(child)) {
      "slot"
    } else {
      "index"
    }
    visited <- c(visited, index)
    state$names <- switch(
      state$kind,
      name = {
        # Reuse the binding snapshot without enumerating the environment again.
        key <- paste(visited, collapse = "/")
        if (
          is.environment(state$child_names) &&
            exists(key, envir = state$child_names, inherits = FALSE)
        ) {
          get(key, envir = state$child_names, inherits = FALSE)
        } else {
          child_names <- workspace_env_names(child)
          if (is.environment(state$child_names)) assign(key, child_names, envir = state$child_names)
          child_names
        }
      },
      slot = methods::slotNames(child),
      index = names(child)
    )
    label <- if (!is.null(child_name) && !is.na(child_name) && nzchar(child_name)) {
      child_name
    } else {
      paste0("[[", index, "]]")
    }
    state$breadcrumbs <- c(state$breadcrumbs, list(list(label = label, path = I(as.list(visited)))))
  }
  state$path <- as.list(visited)
  state
}

listview_format_values <- function(values) {
  # Format before extracting individual elements, which may discard their class.
  formatted <- dataview_format_column(values)
  if (is.character(values) && !is.object(values)) {
    return(encodeString(formatted, quote = "\"", na.encode = TRUE))
  }
  if (is.numeric(formatted) && !is.object(formatted)) {
    # Match the numeric precision sent to the data viewer over IPC.
    formatted <- vapply(
      formatted,
      function(value) {
        if (is.finite(value)) {
          as.character(jsonlite::toJSON(value, auto_unbox = TRUE, digits = NA))
        } else {
          as.character(value)
        }
      },
      character(1)
    )
  } else if (!is.character(formatted)) {
    formatted <- format(formatted, trim = TRUE, justify = "none")
  }
  formatted[is.na(formatted)] <- "NA"
  formatted
}

listview_summary <- function(object) {
  if (is.atomic(object) || inherits(object, "POSIXlt")) {
    size <- length(object)
    type <- if (is.object(object)) {
      paste(class(object), collapse = "/")
    } else {
      switch(
        typeof(object),
        integer = "int",
        double = "num",
        complex = "cplx",
        logical = "logi",
        character = "chr",
        raw = "raw"
      )
    }
    if (!size) {
      return(paste0(type, "(0)"))
    }
    shape <- if (!is.null(dim(object))) {
      paste0(" [", paste0("1:", dim(object), collapse = ", "), "]")
    } else if (size > 1L) {
      paste0(" [1:", size, "]")
    }
    numeric_preview <- is.numeric(object) && !is.object(object)
    preview_size <- if (numeric_preview) min(size, 5L) else 1L
    # Subset before formatting so even very large vectors have a bounded preview.
    values <- object[seq_len(preview_size)]
    formatted <- if (numeric_preview) {
      vapply(values, format, "", digits = 3L, trim = TRUE, justify = "none")
    } else {
      listview_format_values(values)
    }
    paste0(type, shape, " ", paste(formatted, collapse = " "), if (size > preview_size) " ...")
  } else {
    trimws(try_capture_str(object))
  }
}

get_workspace_children <- function(name = NULL, path = list(), start = 1L, view_id = NULL) {
  tryCatch(
    {
      vector_rows <- FALSE
      if (is.null(view_id)) {
        object <- workspace_object(name, path)
        kind <- if (is.environment(object)) {
          "name"
        } else if (isS4(object)) {
          "slot"
        } else {
          "index"
        }
        child_names <- switch(
          kind,
          name = workspace_env_names(object),
          slot = methods::slotNames(object),
          index = names(object)
        )
      } else {
        state <- dataview_get_state(view_id)
        if (!identical(state$type, "list")) {
          stop("Not a list view")
        }
        state <- listview_location(state, path)
        object <- state$data
        vector_rows <- listview_is_vector(object)
        kind <- if (vector_rows) "index" else state$kind
        child_names <- if (vector_rows) names(object) else state$names
      }
      child_count <- if (kind == "index") {
        if (vector_rows) {
          length(object)
        } else {
          workspace_child_count(object)
        }
      } else {
        length(child_names)
      }
      start <- max(1L, as.integer(start))
      end <- min(child_count, start + workspace_child_page_size - 1L)
      if (start > end) {
        return(list(children = I(list()), next_start = NULL))
      }
      formatted_values <- if (vector_rows) listview_format_values(object[seq.int(start, end)])

      children <- lapply(seq.int(start, end), function(index) {
        child_name <- if (is.null(child_names)) NULL else child_names[[index]]
        label <- if (vector_rows) {
          if (!is.null(child_name) && !is.na(child_name) && nzchar(child_name)) {
            child_name
          } else {
            paste0("[", index, "]")
          }
        } else if (kind == "slot") {
          paste0("@ ", child_name)
        } else {
          workspace_child_label(child_name, index)
        }
        unavailable <- if (
          kind == "name" && !exists(child_name, envir = object, inherits = FALSE)
        ) {
          "removed"
        } else if (kind == "name" && bindingIsActive(child_name, object)) {
          "active_binding"
        } else {
          NULL
        }
        if (!is.null(unavailable)) {
          summary <- if (unavailable == "removed") "(removed)" else "(active-binding)"
          if (!is.null(view_id)) {
            return(list(label = label, str = summary, viewable = FALSE, index = index))
          }
          return(list(
            str = paste0(label, ": ", summary),
            class = unavailable,
            type = unavailable,
            has_children = FALSE
          ))
        }
        child <- if (!vector_rows) {
          switch(
            kind,
            name = get(child_name, envir = object, inherits = FALSE),
            slot = methods::slot(object, child_name),
            index = object[[index]]
          )
        }
        summary <- if (vector_rows) {
          formatted_values[[index - start + 1L]]
        } else {
          listview_summary(child)
        }
        if (!is.null(view_id)) {
          list(
            label = label,
            str = summary,
            viewable = !vector_rows,
            index = index,
            has_children = !vector_rows && workspace_child_count(child) > 0L
          )
        } else {
          selector <- if (kind == "index") {
            list(kind = kind, value = index, name = child_name)
          } else {
            list(kind = kind, value = child_name)
          }
          workspace_child_item(child, paste0(label, ": ", summary), selector)
        }
      })
      list(children = I(children), next_start = if (end < child_count) end + 1L else NULL)
    },
    error = function(e) {
      if (!is.null(view_id)) {
        stop(e)
      }
      list(children = I(list()), next_start = NULL)
    }
  )
}

handle_listview_view <- function(view_id, index, path = list(), open_view = TRUE) {
  state <- .sess_env$dataviews[[as.character(view_id)]]
  if (is.null(state) || !identical(state$type, "list")) {
    return(FALSE)
  }
  path <- c(path, list(index))
  location <- tryCatch(listview_location(state, path), error = function(e) NULL)
  if (is.null(location)) {
    return(FALSE)
  }
  if (listview_supported(location$data)) {
    return(listview_navigation(location))
  }
  listview_require_open(open_view)
  workspace_show_view(location$data, location$title, state$owner %||% state$title)
}

listview_require_open <- function(open_view) {
  if (!isTRUE(open_view)) {
    stop("Take control of this session to open this item.", call. = FALSE)
  }
}

# Hover and completion for the socket session. Requests are resolved with the
# shared inspection parser and resolver (inspection.R) without evaluating the
# request text. Hover and completion are shown without an explicit user
# action, so any failure, including invalid requests and errors from methods
# such as `.DollarNames()`, is reported to the editor as no result rather than
# as an error with a console warning. Interrupts are not caught, so that the
# dispatcher can reply that the request was interrupted.
handle_hover <- function(expr_str) {
  tryCatch(inspection_hover(expr_str), error = function(e) NULL)
}

handle_complete <- function(expr_str, trigger = NULL) {
  tryCatch(inspection_completion(expr_str, trigger), error = function(e) NULL)
}

# Completion items for the members of `obj` after the `trigger` operator.
completion_items <- function(obj, trigger = NULL) {
  if (is.null(obj) || is.null(trigger)) {
    return(NULL)
  }

  if (trigger == "$") {
    nms <- if (is.object(obj)) {
      utils::.DollarNames(obj, pattern = "")
    } else if (is.recursive(obj)) {
      names(obj)
    } else {
      NULL
    }

    if (is.null(nms)) {
      return(NULL)
    }

    return(lapply(nms, function(n) {
      item <- obj[[n]]
      list(name = n, type = typeof(item), str = paste0(class(item), collapse = ", "))
    }))
  }

  # TODO: S7 objects are not S4, so their properties are not offered after `@`
  # yet. They can be recognised without S7 (class "S7_object"), but listing
  # property names needs S7::prop_names() or S7 internals.
  if (trigger == "@" && isS4(obj)) {
    nms <- methods::slotNames(obj)
    return(lapply(nms, function(n) {
      item <- methods::slot(obj, n)
      list(name = n, type = typeof(item), str = paste0(class(item), collapse = ", "))
    }))
  }

  NULL
}

handle_plot_latest <- function(params) {
  record <- .sess_env$latest_plot_record
  if (is.null(record)) {
    return(list(data = NULL))
  }

  width <- if (is.null(params$width)) 800 else as.numeric(params$width)
  height <- if (is.null(params$height)) 600 else as.numeric(params$height)
  format <- if (is.null(params$format)) "svglite" else as.character(params$format)

  plot_file <- tempfile(tmpdir = .sess_env$tempdir, fileext = paste0(".", format))

  dev_args <- params$devArgs
  if (is.null(dev_args)) {
    dev_args <- list()
  }
  # Remove arguments that we handle ourselves
  dev_args$filename <- NULL
  dev_args$file <- NULL
  dev_args$width <- NULL
  dev_args$height <- NULL
  dev_args$res <- NULL

  if (format == "svglite") {
    if (requireNamespace("svglite", quietly = TRUE)) {
      do.call(
        svglite::svglite,
        c(list(filename = plot_file, width = width / 72, height = height / 72), dev_args)
      )
    } else {
      # Fallback to png
      do.call(
        grDevices::png,
        c(list(filename = plot_file, width = width, height = height, res = 72), dev_args)
      )
    }
  } else {
    do.call(
      grDevices::png,
      c(list(filename = plot_file, width = width, height = height, res = 72), dev_args)
    )
  }

  on.exit({
    if (file.exists(plot_file)) unlink(plot_file)
  })

  grDevices::replayPlot(record)
  grDevices::dev.off()

  if (file.exists(plot_file)) {
    raw_img <- readBin(plot_file, "raw", file.info(plot_file)$size)
    list(
      data = as.character(jsonlite::base64_enc(raw_img)),
      format = if (format == "svglite" && !requireNamespace("svglite", quietly = TRUE)) {
        "png"
      } else {
        format
      }
    )
  } else {
    list(data = NULL)
  }
}

get_column_def <- function(name, field, value) {
  tooltip <- sprintf("%s, class: [%s], type: %s", name, toString(class(value)), typeof(value))
  units <- attr(value, "units", exact = TRUE)
  if (!is.null(units)) {
    tooltip <- sprintf("%s, units: %s", tooltip, toString(units))
  }
  if (!is.null(dim(value))) {
    # A matrix/array column contains one composite cell per row. Treating its
    # flattened elements as scalar sort/filter values invents out-of-range rows.
    type <- "textColumn"
    filter <- FALSE
  } else if (inherits(value, "integer64")) {
    if (!requireNamespace("bit64", quietly = TRUE)) {
      stop("Viewing integer64 columns requires the optional 'bit64' package")
    }
    type <- "bigintColumn"
    filter <- "agBigIntColumnFilter"
  } else if (is.numeric(value) && !is.object(value)) {
    type <- "numericColumn"
    filter <- "agNumberColumnFilter"
  } else if (inherits(value, "Date")) {
    type <- "dateColumn"
    filter <- "agDateColumnFilter"
  } else if (inherits(value, "POSIXct") || inherits(value, "POSIXlt")) {
    type <- "datetimeColumn"
    filter <- "agDateColumnFilter"
  } else if (is.logical(value) && !is.object(value)) {
    type <- "booleanColumn"
    filter <- TRUE
  } else {
    type <- "textColumn"
    filter <- "agTextColumnFilter"
  }
  sortable <- is.null(dim(value)) &&
    !is.complex(value) &&
    !(is.list(value) && !inherits(value, "POSIXlt")) &&
    !is.raw(value)
  if (identical(field, "0")) {
    sortable <- FALSE
    filter <- FALSE
  }
  if (!sortable) {
    filter <- FALSE
  }
  col_def <- list(
    headerName = jsonlite::unbox(name),
    headerTooltip = jsonlite::unbox(tooltip),
    field = jsonlite::unbox(field),
    type = jsonlite::unbox(type),
    filter = jsonlite::unbox(filter),
    sortable = jsonlite::unbox(sortable)
  )
  if (identical(type, "booleanColumn")) {
    col_def$cellDataType <- jsonlite::unbox("boolean")
  }
  if (identical(field, "0")) {
    col_def$lockPosition <- jsonlite::unbox("left")
    col_def$suppressHeaderMenuButton <- jsonlite::unbox(TRUE)
  }
  col_def
}

dataview_is_table <- function(data) {
  is.data.frame(data) ||
    is.matrix(data) ||
    inherits(data, "ArrowTabular") ||
    inherits(data, "polars_data_frame")
}

dataview_schema <- function(data) {
  if (inherits(data, "ArrowTabular")) {
    return(data$Slice(0L, 0L)$to_data_frame())
  }
  if (inherits(data, "polars_data_frame")) {
    return(as.data.frame(data$slice(0L, 0L)))
  }
  data[0, , drop = FALSE]
}

dataview_slice <- function(data, row_idx) {
  if (inherits(data, "ArrowTabular")) {
    if (!length(row_idx)) {
      return(data$Slice(0L, 0L)$to_data_frame())
    }
    return(data[row_idx, ]$to_data_frame())
  }
  if (inherits(data, "polars_data_frame")) {
    if (!length(row_idx)) {
      return(as.data.frame(data$slice(0L, 0L)))
    }
    if (length(row_idx) == 1L || all(diff(row_idx) == 1L)) {
      return(as.data.frame(data$slice(row_idx[[1L]] - 1L, length(row_idx))))
    }
    return(as.data.frame(data[row_idx, ]))
  }
  if (is.matrix(data) && is.object(data)) {
    page <- lapply(seq_len(ncol(data)), function(position) data[row_idx, position])
    names(page) <- colnames(data)
    return(as.data.frame(page, optional = TRUE))
  }
  data[row_idx, , drop = FALSE]
}

dataview_column <- function(data, position) {
  if (inherits(data, "ArrowTabular")) {
    return(as.vector(data[[position]]))
  }
  if (inherits(data, "polars_data_frame")) {
    return(as.data.frame(data[, position])[[1L]])
  }
  if (is.matrix(data)) {
    return(data[, position])
  }
  data[[position]]
}

dataview_to_state <- function(data) {
  if (!dataview_is_table(data)) {
    stop("data must be a data frame, matrix, Arrow table, or Polars data frame")
  }

  n <- nrow(data)
  colnames <- if (inherits(data, "ArrowTabular") || inherits(data, "polars_data_frame")) {
    names(data)
  } else {
    colnames(data)
  }
  if (is.null(colnames)) {
    colnames <- sprintf("(X%d)", seq_len(ncol(data)))
  } else {
    colnames <- trimws(colnames)
  }

  row_index <- if (is.data.frame(data) && .row_names_info(data) > 0L) {
    rownames(data)
  } else if (is.matrix(data)) {
    rownames(data)
  } else {
    NULL
  }

  headers <- c(" ", colnames)
  fields <- as.character(seq_along(headers) - 1L)
  schema <- dataview_schema(data)
  cols <- c(
    list(if (is.null(row_index)) integer() else character()),
    lapply(seq_len(ncol(schema)), function(position) dataview_column(schema, position))
  )

  list(
    data = data,
    row_index = row_index,
    columns = .mapply(get_column_def, list(headers, fields, cols), NULL),
    total_rows = n,
    query_key = NULL,
    query_indices = NULL
  )
}

dataview_columns <- function(state) {
  state$columns
}

dataview_new_id <- function() {
  repeat {
    # Viewing data must neither advance nor initialize the analyst's RNG stream.
    .sess_env$dataview_sequence <- (.sess_env$dataview_sequence %||% 0) + 1
    view_id <- sprintf("dv_%d_%.0f", Sys.getpid(), .sess_env$dataview_sequence)
    if (is.null(.sess_env$dataviews) || is.null(.sess_env$dataviews[[view_id]])) {
      return(view_id)
    }
  }
}

dataview_set_state <- function(view_id, state) {
  if (is.null(.sess_env$dataviews)) {
    .sess_env$dataviews <- list()
  }
  state$state_generation <- (.sess_env$dataviews[[view_id]]$state_generation %||% 0L) + 1L
  .sess_env$dataviews[[view_id]] <- state
  state
}

dataview_register <- function(data, view_id = NULL, live = FALSE) {
  if (is.null(view_id)) {
    view_id <- dataview_new_id()
  }

  state <- dataview_to_state(data)
  state$live <- live
  state$revision <- .sess_env$dataview_revision %||% 0
  state <- dataview_set_state(view_id, state)
  list(
    view_id = view_id,
    state_generation = state$state_generation,
    total_rows = state$total_rows,
    columns = dataview_columns(state)
  )
}

dataview_get_state <- function(view_id, refresh = FALSE) {
  if (is.null(.sess_env$dataviews) || is.null(.sess_env$dataviews[[view_id]])) {
    stop(sprintf("Unknown dataview id: %s", view_id))
  }
  state <- .sess_env$dataviews[[view_id]]
  if (isTRUE(state$live)) {
    current <- dataview_to_state(state$data)
    if (!refresh && !identical(current$columns, state$columns)) {
      stop("Table columns changed. Reopen Data viewer from the cell to refresh the full table.")
    }
    revision <- .sess_env$dataview_revision %||% 0
    if (
      refresh ||
        !identical(state$revision, revision) ||
        !identical(state$total_rows, current$total_rows)
    ) {
      current$live <- TRUE
      current$revision <- revision
      current$state_generation <- state$state_generation
      state <- current
      .sess_env$dataviews[[view_id]] <- state
    }
  }
  state
}

dataview_column_values <- function(state, position, row_idx = NULL) {
  if (position == 1L) {
    if (is.null(state$row_index)) {
      return(if (is.null(row_idx)) seq_len(state$total_rows) else row_idx)
    }
    values <- if (is.null(row_idx)) state$row_index else state$row_index[row_idx]
    return(if (is.matrix(state$data)) trimws(values) else values)
  }

  if (!is.null(row_idx) && is.matrix(state$data)) {
    return(state$data[row_idx, position - 1L])
  }
  values <- dataview_column(state$data, position - 1L)
  if (is.null(row_idx)) values else values[row_idx]
}

# List cells can themselves contain millions of values. Bound traversal before
# copying, class printing or JSON encoding, while retaining small useful values.
dataview_preview_text <- function(value) {
  prefix <- substr(value, 1L, 1001L)
  long <- !is.na(prefix) & nchar(prefix) > 1000L
  prefix[long] <- paste0(substr(prefix[long], 1L, 1000L), "… [truncated]")
  prefix
}

dataview_cell_preview <- function(value, depth = 0L, budget = new.env(parent = emptyenv())) {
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
    value <- dataview_slice(value, seq_len(nrow(value)))
    for (i in seq_len(ncol(value))) {
      if (is.list(value[[i]]) && is.null(dim(value[[i]])) && !inherits(value[[i]], "POSIXlt")) {
        value[[i]] <- lapply(value[[i]], dataview_cell_preview, depth = depth + 1L, budget = budget)
      } else if (is.character(value[[i]])) {
        value[[i]] <- dataview_preview_text(value[[i]])
      }
    }
    return(value)
  }
  if (is.list(value) && !is.object(value)) {
    return(lapply(value, dataview_cell_preview, depth = depth + 1L, budget = budget))
  }
  if (is.character(value)) {
    return(dataview_preview_text(value))
  }
  if (is.complex(value)) {
    formatted <- format(value, trim = TRUE, justify = "none")
    formatted[is.na(value)] <- NA_character_
    return(formatted)
  }
  value
}

dataview_format_column <- function(values, truncate = TRUE) {
  if (is.character(values)) {
    return(if (truncate) dataview_preview_text(values) else values)
  }
  # jsonlite's complex formatter rejects the IPC precision setting, digits = NA.
  if (is.complex(values)) {
    formatted <- format(values, trim = TRUE, justify = "none")
    formatted[is.na(values)] <- NA_character_
    return(formatted)
  }
  if (is.list(values) && is.null(dim(values)) && !inherits(values, "POSIXlt")) {
    return(lapply(values, dataview_cell_preview))
  }
  if (!is.object(values) || !is.null(dim(values))) {
    return(values)
  }

  # Let the class supply its display, without changing the stored values used for sorting.
  formatted <- tryCatch(format(values, trim = TRUE, justify = "none"), error = function(e) NULL)
  if (!is.character(formatted) || !is.null(dim(formatted)) || length(formatted) != length(values)) {
    formatted <- tryCatch(as.character(values), error = function(e) NULL)
  }
  if (!is.character(formatted) || !is.null(dim(formatted)) || length(formatted) != length(values)) {
    return(values)
  }
  tryCatch(
    {
      formatted[is.na(values)] <- NA_character_
      formatted
    },
    error = function(e) values
  )
}

dataview_match_condition <- function(values, cond) {
  if (is.null(cond$type)) {
    return(rep(TRUE, length(values)))
  }

  cond_type <- as.character(cond$type)
  if (cond_type == "blank") {
    return(is.na(values) | trimws(as.character(values)) == "")
  }
  if (cond_type == "notBlank") {
    return(!(is.na(values) | trimws(as.character(values)) == ""))
  }

  if (is.logical(values) && cond_type == "true") {
    result <- !is.na(values) & values
  } else if (is.logical(values) && cond_type == "false") {
    result <- !is.na(values) & !values
  } else if (
    inherits(values, "Date") || inherits(values, "POSIXct") || inherits(values, "POSIXlt")
  ) {
    if (inherits(values, "Date")) {
      ds <- as.Date(values)
      d1 <- as.Date(if (is.null(cond$dateFrom)) cond$filter else cond$dateFrom)
      d2 <- as.Date(if (is.null(cond$dateTo)) cond$filterTo else cond$dateTo)
    } else {
      ds <- as.POSIXct(values)
      tz <- attr(ds, "tzone", exact = TRUE) %||% ""
      d1 <- as.POSIXct(if (is.null(cond$dateFrom)) cond$filter else cond$dateFrom, tz = tz)
      d2 <- as.POSIXct(if (is.null(cond$dateTo)) cond$filterTo else cond$dateTo, tz = tz)
    }
    result <- switch(
      cond_type,
      equals = ds == d1,
      notEqual = ds != d1,
      greaterThan = ds > d1,
      greaterThanOrEqual = ds >= d1,
      lessThan = ds < d1,
      lessThanOrEqual = ds <= d1,
      inRange = ds >= d1 & ds <= d2,
      rep(TRUE, length(values))
    )
  } else if (is.numeric(values) || is.logical(values)) {
    if (inherits(values, "integer64")) {
      nums <- values
      f1 <- bit64::as.integer64(cond$filter)
      f2 <- bit64::as.integer64(cond$filterTo)
    } else {
      nums <- as.numeric(values)
      f1 <- suppressWarnings(as.numeric(cond$filter))
      f2 <- suppressWarnings(as.numeric(cond$filterTo))
    }
    result <- switch(
      cond_type,
      equals = nums == f1,
      notEqual = nums != f1,
      greaterThan = nums > f1,
      greaterThanOrEqual = nums >= f1,
      lessThan = nums < f1,
      lessThanOrEqual = nums <= f1,
      inRange = nums >= f1 & nums <= f2,
      rep(TRUE, length(values))
    )
  } else {
    text <- tolower(as.character(values))
    filter_value <- tolower(as.character(cond$filter %||% ""))
    result <- switch(
      cond_type,
      equals = text == filter_value,
      notEqual = text != filter_value,
      contains = grepl(filter_value, text, fixed = TRUE),
      notContains = !grepl(filter_value, text, fixed = TRUE),
      startsWith = startsWith(text, filter_value),
      endsWith = endsWith(text, filter_value),
      rep(TRUE, length(values))
    )
  }

  result[is.na(result)] <- FALSE
  result
}

dataview_filter_values <- function(values, model) {
  conditions <- model$conditions
  if (is.null(conditions) && !is.null(model$condition1)) {
    conditions <- Filter(Negate(is.null), list(model$condition1, model$condition2))
  }
  if (is.null(conditions) || !length(conditions)) {
    return(dataview_match_condition(values, model))
  }

  matches <- lapply(conditions, function(cond) dataview_match_condition(values, cond))
  if (identical(toupper(model$operator), "OR")) {
    Reduce(`|`, matches)
  } else {
    Reduce(`&`, matches)
  }
}

`%||%` <- function(x, y) {
  if (is.null(x)) y else x
}

dataview_field_position <- function(field, column_count) {
  position <- suppressWarnings(as.integer(field)) + 1L
  if (is.na(position) || position < 1L || position > column_count) {
    return(NA_integer_)
  }
  position
}

dataview_apply_filter_model <- function(state, filter_model, row_idx) {
  if (is.null(filter_model) || !length(filter_model)) {
    return(row_idx)
  }

  matched <- NULL

  for (col_id in names(filter_model)) {
    col_model <- filter_model[[col_id]]
    col_pos <- dataview_field_position(col_id, length(state$columns))
    if (is.na(col_pos)) {
      next
    }
    if (isFALSE(state$columns[[col_pos]]$filter)) {
      next
    }

    values <- dataview_column_values(state, col_pos, row_idx)
    if (state$columns[[col_pos]]$type == "textColumn") {
      values <- dataview_format_column(values, truncate = FALSE)
    }
    column_match <- dataview_filter_values(values, col_model)
    column_match[is.na(column_match)] <- FALSE
    matched <- if (is.null(matched)) column_match else matched & column_match
  }

  if (is.null(matched)) {
    row_idx
  } else if (is.null(row_idx)) {
    which(matched)
  } else {
    row_idx[matched]
  }
}

dataview_apply_sort_model <- function(state, sort_model, row_idx) {
  if (is.null(sort_model) || !length(sort_model)) {
    return(row_idx)
  }

  sort_specs <- list()

  for (sort_item in sort_model) {
    col_id <- as.character(sort_item$colId %||% "")
    col_pos <- dataview_field_position(col_id, length(state$columns))
    if (is.na(col_pos)) {
      next
    }
    if (isFALSE(state$columns[[col_pos]]$sortable)) {
      next
    }

    raw_values <- dataview_column_values(state, col_pos, row_idx)
    is_desc <- identical(as.character(sort_item$sort), "desc")
    sort_vec <- if (is.factor(raw_values) && !is.ordered(raw_values)) {
      as.character(raw_values)
    } else {
      raw_values
    }

    sort_specs[[length(sort_specs) + 1L]] <- list(values = sort_vec, decreasing = is_desc)
  }

  if (!length(sort_specs)) {
    return(row_idx)
  }

  row_order <- NULL
  for (i in rev(seq_along(sort_specs))) {
    spec <- sort_specs[[i]]
    values <- if (is.null(row_order)) spec$values else spec$values[row_order]
    order_index <- if (inherits(values, "integer64")) {
      bit64::order(values, na.last = TRUE, decreasing = spec$decreasing)
    } else {
      order(values, na.last = TRUE, decreasing = spec$decreasing, method = "radix")
    }
    row_order <- if (is.null(row_order)) order_index else row_order[order_index]
  }
  if (is.null(row_idx)) row_order else row_idx[row_order]
}

dataview_query_key <- function(sort_model, filter_model) {
  jsonlite::toJSON(
    list(
      sortModel = if (is.null(sort_model) || !length(sort_model)) NULL else sort_model,
      filterModel = if (is.null(filter_model) || !length(filter_model)) NULL else filter_model
    ),
    auto_unbox = TRUE,
    null = "null",
    force = TRUE,
    digits = NA
  )
}

dataview_query_indices <- function(state, sort_model, filter_model) {
  if (
    (is.null(sort_model) || !length(sort_model)) && (is.null(filter_model) || !length(filter_model))
  ) {
    return(NULL)
  }

  # NULL means the original order. Avoid materializing an identity index and
  # subsetting every full column just to reproduce its existing values.
  row_idx <- dataview_apply_filter_model(state, filter_model, NULL)
  dataview_apply_sort_model(state, sort_model, row_idx)
}

dataview_rows <- function(state, row_idx) {
  page <- dataview_slice(state$data, row_idx)
  if (is.matrix(page)) {
    page <- as.data.frame(page, optional = TRUE)
  }
  if (is.data.frame(page)) {
    for (position in seq_len(ncol(page))) {
      if (inherits(page[[position]], "POSIXct") || inherits(page[[position]], "POSIXlt")) {
        page[[position]] <- format(page[[position]], "%Y-%m-%dT%H:%M:%S")
      } else if (inherits(page[[position]], "integer64")) {
        page[[position]] <- as.character(page[[position]])
      } else if (state$columns[[position + 1L]]$type == "textColumn") {
        page[[position]] <- dataview_format_column(page[[position]])
      }
    }
  }
  rows <- cbind(data.frame(dataview_column_values(state, 1L, row_idx), check.names = FALSE), page)
  names(rows) <- as.character(seq_len(ncol(rows)) - 1L)
  rownames(rows) <- NULL
  rows
}

handle_dataview_init <- function(params) {
  view_id <- as.character(params$view_id %||% "")
  state <- dataview_get_state(view_id, refresh = TRUE)
  list(columns = dataview_columns(state), totalRows = state$total_rows, live = isTRUE(state$live))
}

handle_dataview_page <- function(params) {
  view_id <- as.character(params$view_id %||% "")
  state <- dataview_get_state(view_id)

  start_row <- suppressWarnings(as.integer(params$startRow %||% 0L))
  end_row <- suppressWarnings(as.integer(params$endRow %||% min(state$total_rows, 500L)))
  if (is.na(start_row) || start_row < 0L) {
    start_row <- 0L
  }
  if (is.na(end_row) || end_row < start_row) {
    end_row <- start_row
  }

  sort_model <- params$sortModel %||% list()
  filter_model <- params$filterModel %||% list()
  query_key <- dataview_query_key(sort_model, filter_model)
  if (!identical(query_key, state$query_key)) {
    state$query_key <- query_key
    state$query_indices <- dataview_query_indices(state, sort_model, filter_model)
    .sess_env$dataviews[[view_id]] <- state
  }

  total <- if (is.null(state$query_indices)) {
    state$total_rows
  } else {
    length(state$query_indices)
  }
  end_exclusive <- min(total, end_row)
  if (start_row >= total || start_row >= end_exclusive) {
    display_idx <- integer(0)
    page_idx <- integer(0)
  } else {
    display_idx <- seq.int(start_row + 1L, end_exclusive)
    page_idx <- if (is.null(state$query_indices)) {
      display_idx
    } else {
      state$query_indices[display_idx]
    }
  }

  result <- list(
    rows = dataview_rows(state, page_idx),
    totalRows = total,
    totalUnfiltered = state$total_rows,
    lastRow = total
  )
  if (isTRUE(params$formatNumbers)) {
    # Format only the requested page, using the session's digits, scipen and OutDec.
    # Keep raw rows unchanged for sorting, filtering and full-precision inspection.
    numeric_fields <- vapply(
      state$columns,
      function(column) column$type == "numericColumn" && column$field != "0",
      logical(1)
    )
    result$formattedColumns <- lapply(result$rows[numeric_fields], function(values) {
      I(format(values, trim = TRUE, justify = "none"))
    })
  }
  result
}

handle_dataview_dispose <- function(params) {
  view_id <- as.character(params$view_id %||% "")
  state <- if (is.null(.sess_env$dataviews)) NULL else .sess_env$dataviews[[view_id]]
  state_generation <- suppressWarnings(as.integer(params$state_generation %||% NA_integer_))
  if (!is.null(state) && identical(state$state_generation, state_generation)) {
    .sess_env$dataviews[[view_id]] <- NULL
  }
  TRUE
}

# jdv data viewer backend (experimental) -----------------------------------
#
# When the jdv package is available, View() registers data frames, matrices,
# lists and Arrow data with jdv instead of the sess data viewer. jdv talks to the
# viewer over its own local transport, whose address VS Code provides per
# session; sess only registers the views. Set `options(sess.dataviewer = "sess")`
# to keep using the sess data viewer.

.jdv_arrow_classes <- c(
  "ArrowTabular",
  "RecordBatchReader",
  "nanoarrow_array_stream",
  "polars_data_frame"
)

.jdv_is_arrow <- function(x) {
  inherits(x, .jdv_arrow_classes)
}

# Return a row-count hint when an Arrow source exposes dimensions without reading
# its data. Forward-only readers and streams return NULL from nrow().
.jdv_arrow_nrow <- function(x) {
  count <- tryCatch(nrow(x), error = function(e) NULL)
  if (
    is.numeric(count) &&
      !is.complex(count) &&
      length(count) == 1L &&
      is.finite(count) &&
      count >= 0 &&
      count == floor(count)
  ) {
    unname(as.numeric(count))
  }
}

# The oldest jdv release whose handle API and protocol sess implements.
.jdv_min_version <- "0.1.0"

.configure_jdv_tools <- function(config) {
  .sess_env$jdv_tools <- if (
    is.list(config) &&
      all(vapply(
        config[c("tool_root", "library_helper", "consent_helper", "prepare_helper")],
        .ipc_json_string,
        logical(1L)
      ))
  ) {
    config
  }
}

# The consent directory of the host that accepted the latest attachment. NULL
# means that host has no consent service, so View() does not offer to install.
.set_jdv_consent_directory <- function(directory) {
  config <- .sess_env$jdv_tools
  if (!is.null(config)) {
    config$consent_directory <- directory %||% ""
    .sess_env$jdv_tools <- config
  }
}

.jdv_tool_preparer <- function() {
  config <- .sess_env$jdv_tools
  if (is.null(config)) {
    return(NULL)
  }
  setup <- new.env(parent = baseenv())
  sys.source(config$prepare_helper, envir = setup)
  tool_environment <- setup$vscode_r_load_tool_helpers(c(
    config$library_helper,
    config$consent_helper
  ))
  consent_available <- function() {
    directory <- config$consent_directory
    if (!.ipc_json_string(directory) || !dir.exists(directory)) {
      return(FALSE)
    }
    if (!isTRUE(config$require_live_consent)) {
      return(TRUE)
    }
    # Interactive services refresh a marker every second while they control the
    # session. The expiry also handles a host that exited without removing it.
    markers <- list.files(
      directory,
      "^\\.jdv-consent-live-[a-f0-9]+$",
      all.files = TRUE,
      full.names = TRUE
    )
    age <- as.numeric(difftime(Sys.time(), file.mtime(markers), units = "secs"))
    any(age <= 3, na.rm = TRUE)
  }
  function(install) {
    setup$vscode_r_prepare_jdv(
      config$tool_root,
      config$consent_directory,
      config$library_helper,
      config$consent_helper,
      as.character(.jdv_min_version),
      can_prompt = install && !isTRUE(.sess_env$jdv_offer_declined) && consent_available(),
      tool_environment = tool_environment,
      consent_available = consent_available,
      on_decline = function() .sess_env$jdv_offer_declined <- TRUE
    )
  }
}

# Whether the jdv namespace loads and meets the supported minimum version.
.jdv_supported <- function(install = FALSE, prepare = .jdv_tool_preparer()) {
  if (isNamespaceLoaded("jdv")) {
    compatible <- package_version(getNamespaceVersion("jdv")) >= .jdv_min_version
    if (!compatible && install) {
      message("Restart R before using a compatible jdv version; an older jdv is already loaded.")
    }
    return(compatible)
  }
  prepared <- tryCatch(
    if (!is.null(prepare)) prepare(install),
    error = function(e) {
      if (install) message("Could not prepare jdv: ", conditionMessage(e))
      FALSE
    }
  )
  if (isTRUE(prepared)) {
    return(TRUE)
  }
  # A manually connected sess can still use a compatible user library.
  for (library in .libPaths()) {
    version <- tryCatch(utils::packageVersion("jdv", lib.loc = library), error = function(e) NULL)
    if (!is.null(version) && version >= .jdv_min_version) {
      return(requireNamespace("jdv", lib.loc = library, quietly = TRUE))
    }
  }
  FALSE
}

# Make sure jdv has a persistent connection to the viewer host of the client
# that controls this session now. Control can move to another client, so the
# host is resolved for every view, and a connection that sess opened to another
# host is replaced.
# Returns FALSE, leaving the user's own jdv state untouched, when the sess data
# viewer should be used instead: jdv is missing, too old or opted out, VS Code
# offers no transport, or jdv is already connected elsewhere or owned by an
# embedding host.
# A connection failure falls back to the sess data viewer.
.jdv_connect <- function(address = NULL) {
  if (identical(getOption("sess.dataviewer", "auto"), "sess") || !.jdv_supported()) {
    return(FALSE)
  }
  tryCatch(
    {
      connection <- jdv::jdv_connection()
      owned <- identical(connection$state, "connected") &&
        is.character(.sess_env$jdv_address) &&
        identical(connection$address, .sess_env$jdv_address)
      # jdv_connect() can finish cleaning up a closing transport after its peer
      # disconnected. It still refuses a transport that is in use.
      if (!owned && !connection$state %in% c("disconnected", "closing")) {
        return(FALSE)
      }
      address <- address %||% .jdv_route_address()
      if (!is.character(address) || length(address) != 1L || is.na(address) || !nzchar(address)) {
        return(FALSE)
      }
      if (owned) {
        if (identical(address, connection$address)) {
          return(TRUE)
        }
        .jdv_release()
      }
      # An explicit address leaves discovery.json and the `jdv.address` option of
      # other jdv hosts the user may run alone.
      jdv::jdv_connect(address)
      .sess_env$jdv_address <- address
      TRUE
    },
    error = function(e) FALSE
  )
}

# The listener address of the current route, or NULL when there is none to use.
# Interactive code is dispatched with the route revision the agent expected; if
# R has not applied that revision, for example because the update failed, the
# applied route may belong to a window that lost control and is not used.
# Known limitation: View() outside dispatched code, such as at the console of an
# adopted arf, has no expected revision and uses whatever route R has applied.
.jdv_route_address <- function() {
  route <- .sess_env$attach_jdv
  expected <- .sess_env$interactive_jdv_revision
  if (!is.null(expected) && !isTRUE(route[["revision"]] >= expected)) {
    return(NULL)
  }
  route[["address"]]
}

# Close the connection that .jdv_connect() opened, with all of its views.
.jdv_release <- function() {
  if (is.null(.sess_env$jdv_address)) {
    return(invisible(NULL))
  }
  address <- .sess_env$jdv_address
  .sess_env$jdv_address <- NULL
  if (isNamespaceLoaded("jdv")) {
    try(
      {
        if (identical(jdv::jdv_connection()$address, address)) {
          jdv::jdv_disconnect()
        }
      },
      silent = TRUE
    )
  }
  invisible(NULL)
}

# The variable that View(<expression>) was called with, for jdv to follow.
# jdv::jdv_binding() does the lookup without evaluating anything: it returns
# list(name, env) for a symbol bound in `env` or one of its parents, and NULL
# for other expressions, unreadable bindings (promises, active bindings), unbound
# names and R older than 4.6.0.
# sess only adds the gates: the VS Code setting `r.session.viewers.trackVariables`
# (passed to connect() as `track_variables`, default on), which
# `options(sess.dataviewer.track = TRUE/FALSE)` overrides in both directions.
# View() calls this before it evaluates its argument, so a jdv that is installed
# but not loaded yet is loaded here, without installing one. That happens before
# View() knows whether the value can use jdv at all (an Arrow source without
# nanoarrow cannot), as tracking must look at the binding before it is forced.
.jdv_track_binding <- function(expression, env, prepare = .jdv_tool_preparer()) {
  track <- getOption("sess.dataviewer.track", .sess_env$track_variables %||% TRUE)
  if (
    !is.symbol(expression) ||
      !nzchar(as.character(expression)) ||
      !isTRUE(track) ||
      !.jdv_supported(prepare = prepare)
  ) {
    return(NULL)
  }
  tryCatch(jdv::jdv_binding(expression, env), error = function(e) NULL)
}

# Show `x` with jdv. Returns FALSE when jdv cannot be used, so the caller falls
# back to the sess data viewer.
#
# The title is jdv's display slot: View() with the same title replaces the view
# and increments its generation. Grids are paged so that sorting and filtering
# stay in R. When `binding` names the variable that holds `x`, jdv follows it and
# rebuilds the view as the next generation after the variable is reassigned. jdv
# rejects the binding with a jdv_error if it does not hold `x` (for example
# View(x) called through do.call()); then the view is registered without
# tracking, since View() must not fail because of it. Arrow sources are
# sequential and cannot be tracked, so they never get a binding.
#
# jdv checks tracked variables from its own task callback and sends the update
# over the transport itself, so sess needs no task callback of its own for it.
# Only an embedding host that collects jdv_notifications() must call
# jdv_rpc(NULL) first.
.jdv_show <- function(x, title_key, binding = NULL, address = NULL) {
  if (.jdv_is_arrow(x) && !requireNamespace("nanoarrow", quietly = TRUE)) {
    return(FALSE)
  }
  row_count <- if (.jdv_is_arrow(x)) .jdv_arrow_nrow(x) else NULL
  title <- if (nzchar(title_key)) title_key else NULL
  # Only jdv errors about the binding are retried without it; anything else
  # ends in FALSE so that View() falls back to the sess data viewer.
  .jdv_show_registered(
    function() {
      if (!is.null(binding) && !.jdv_is_arrow(x)) {
        registered <- tryCatch(
          {
            jdv::jdv_register(x, title = title, mode = "paged", binding = binding)
          },
          jdv_error = function(e) FALSE
        )
        if (!identical(registered, FALSE)) {
          return(registered)
        }
      }
      jdv::jdv_register(x, title = title, mode = "paged")
    },
    address,
    row_count
  )
}

# Connect and register a view, sharing the same failure contract for values and
# Interactive handles. A row-count notification is best-effort display metadata.
.jdv_show_registered <- function(register, address = NULL, row_count = NULL) {
  if (!.jdv_connect(address)) {
    return(FALSE)
  }
  tryCatch(
    {
      registration <- register()
      if (!is.null(row_count)) {
        # A notification is only a hint; it must not make a successful View fail.
        try(
          notify_client(
            "jdv/rowCount",
            list(
              view = registration$id,
              generation = registration$generation,
              nrow = row_count,
              address = .sess_env$jdv_address
            )
          ),
          silent = TRUE
        )
      }
      TRUE
    },
    error = function(e) FALSE
  )
}
