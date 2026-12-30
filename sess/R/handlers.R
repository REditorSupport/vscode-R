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
  if (has_base_method(object, "length")) NULL else length(object)
}

# Check for custom dispatch without forcing a method binding.
has_base_method <- function(object, generic) {
  registry <- get(".__S3MethodsTable__.", envir = .BaseNamespaceEnv, inherits = FALSE)
  any(vapply(
    paste0(generic, ".", c(class(object), "default")),
    function(method) {
      # exists(mode = "any") does not force active bindings or promises. Treat an
      # ambiguous binding as a method; getS3method's function lookup would force it.
      exists(method, envir = .GlobalEnv, mode = "any", inherits = TRUE) ||
        exists(method, envir = registry, mode = "any", inherits = FALSE)
    },
    logical(1)
  ))
}

# The tables of other packages that the data viewer opens, described from the
# metadata they already hold, as jdv lists them in its resource tree. An entry
# with `dim` or `length` calls `generic`, so it matches only the
# package's own classes as the first class, which keeps out subclasses defined
# elsewhere, and an entry with `inherits` also requires that class, which keeps
# out unrelated classes of the same name. Other entries are described by class
# alone. The package methods read only stored metadata; nothing here may scan
# data, run a query, or resolve a schema, since the Workspace view is
# refreshed after every top-level command. Before calling the generic, its
# candidate method names are checked in the global environment (see
# workspace_user_method()); other methods that replace the package's own still
# dispatch as usual, as in jdv.
# Only the summary follows jdv's resource tree, which lists these objects as
# leaves. R6 objects such as Arrow Tables stay expandable as environments, so
# users can still open their methods from the Workspace view.
workspace_foreign_tables <- list(
  # Tables and record batches are materialized. A reader holds its schema and
  # reports unknown rows without reading a batch.
  list(
    package = "arrow",
    classes = c("Table", "RecordBatch", "RecordBatchReader", "RecordBatchStreamReader"),
    inherits = "ArrowObject",
    generic = "dim",
    dim = function(x) dim(x)
  ),
  # dim() of a dataset or a query can scan or run the query to count rows, so
  # only the columns are counted. names() reads the stored schema or the
  # columns the query selected.
  list(
    package = "arrow",
    classes = c("Dataset", "FileSystemDataset", "InMemoryDataset", "UnionDataset"),
    inherits = "ArrowObject",
    generic = "names",
    dim = function(x) c(NA, length(names(x)))
  ),
  list(
    package = "arrow",
    classes = "arrow_dplyr_query",
    generic = "names",
    dim = function(x) c(NA, length(names(x)))
  ),
  list(
    package = "polars",
    classes = "polars_data_frame",
    generic = "dim",
    dim = function(x) dim(x)
  ),
  list(
    package = "polars",
    classes = "polars_series",
    generic = "length",
    length = function(x) length(x)
  ),
  # Resolving the schema of a lazy frame can read a file or remote storage,
  # and reading the schema of a stream can wait on its producer.
  list(package = "polars", classes = "polars_lazy_frame"),
  list(package = "nanoarrow", classes = "nanoarrow_array_stream")
)

# Whether the global environment binds a method that dispatching `generic` on
# `classes` would look up, such as `dim.Table`. Such a method could run user
# code, and the method lookup would force an active binding of that name before
# any method is called. exists() forces nothing. A failed check, for example
# on a class name too long for a variable name, counts as a binding.
# Any binding counts, even one that is not a function.
# Known limitation: only the global environment is checked, and only for the
# generic called here and for `$` on the object itself, which package methods
# use to read its fields. Method lookup can still force active bindings outside
# the global environment, or during other nested calls such as names.Schema,
# even when the nested method name is bound in the global environment.
workspace_user_method <- function(generic, classes) {
  methods <- paste0(generic, ".", c(classes, "default"))
  tryCatch(
    any(vapply(
      methods,
      function(method) exists(method, envir = .GlobalEnv, mode = "any", inherits = FALSE),
      logical(1)
    )),
    error = function(e) TRUE
  )
}

# Non-negative whole numbers that a double holds exactly, the first possibly
# NA, or NULL.
workspace_counts <- function(values, n) {
  if (!typeof(values) %in% c("integer", "double") || is.object(values) || length(values) != n) {
    return(NULL)
  }
  values <- as.double(values)
  known <- if (n > 1L && is.na(values[[1L]])) values[-1L] else values
  if (
    anyNA(known) ||
      !all(is.finite(known)) ||
      any(known < 0) ||
      any(known != floor(known)) ||
      any(known > 2^53 - 1)
  ) {
    return(NULL)
  }
  values
}

# The Workspace description of a table of another package, such as
# "Table: 150 x 5" or "FileSystemDataset: ? x 3", or NULL for other objects.
# A package that is not loaded is never loaded for this.
workspace_foreign_str <- function(object, loaded = isNamespaceLoaded) {
  classes <- class(object)
  for (entry in workspace_foreign_tables) {
    calls <- !is.null(entry$dim) || !is.null(entry$length)
    matched <- if (calls) classes[[1L]] %in% entry$classes else any(entry$classes %in% classes)
    if (!is.null(entry$inherits)) {
      matched <- matched && inherits(object, entry$inherits)
    }
    if (!matched || !loaded(entry$package)) {
      next
    }
    first_class <- classes[[1L]]
    if (
      calls &&
        (workspace_user_method(entry$generic, classes) || workspace_user_method("$", classes))
    ) {
      return(first_class)
    }
    if (!is.null(entry$dim)) {
      dims <- workspace_counts(tryCatch(entry$dim(object), error = function(e) NULL), 2L)
      if (!is.null(dims)) {
        counts <- ifelse(is.na(dims), "?", sprintf("%.0f", dims))
        return(paste0(first_class, ": ", paste(counts, collapse = " x ")))
      }
    }
    if (!is.null(entry$length)) {
      size <- workspace_counts(tryCatch(entry$length(object), error = function(e) NULL), 1L)
      if (!is.null(size)) {
        return(paste0(first_class, ", length ", sprintf("%.0f", size)))
      }
    }
    return(first_class)
  }
  NULL
}

get_workspace_data <- function(revision = NULL) {
  env <- .GlobalEnv
  all_names <- workspace_env_names(env)

  describe <- function(name) {
    if (bindingIsActive(name, env)) {
      return(list(
        class = "active_binding",
        type = "active_binding",
        length = 0L,
        str = "(active-binding)",
        has_children = FALSE
      ))
    }

    # Refreshes retry failed promises. With warn = 2, R's retry warning can
    # become an error and leave the promise under evaluation. Suppressing
    # warnings here would also silence warnings from the user's expression.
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
    foreign_str <- workspace_foreign_str(obj)
    info <- list(
      class = class(obj),
      type = obj_type,
      length = obj_length,
      str = if (!is.null(foreign_str)) {
        foreign_str
      } else if (!is.null(obj_dim)) {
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
      info$names <- utils::head(obj_names, 1000L)
    }
    if (isS4(obj)) {
      info$slots <- methods::slotNames(obj)
    }
    if (!is.null(obj_dim)) {
      info$dim <- obj_dim
    }
    info
  }
  # Reading a binding forces a promise, which can fail. Keep the other variables
  # listed, and leave out the error message: it can hold private or changing text.
  objs <- lapply(all_names, function(name) {
    tryCatch(
      describe(name),
      error = function(e) {
        list(
          class = "unavailable",
          type = "unavailable",
          str = "(unavailable)",
          has_children = FALSE
        )
      }
    )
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

# Resolve a Workspace path without evaluating active bindings. A path cached by
# the Workspace view can be stale: ask for a refresh instead of opening another value.
workspace_object <- function(name, path = list()) {
  object <- workspace_binding(name, .GlobalEnv)
  for (selector in path) {
    object <- switch(
      selector$kind,
      index = {
        index <- as.integer(selector$value)
        if (
          index > length(object) ||
            !identical(workspace_name_at(object, index), workspace_name_at(selector, "name"))
        ) {
          workspace_stale()
        }
        object[[index]]
      },
      name = workspace_binding(selector$value, object),
      slot = methods::slot(object, selector$value),
      stop("Unknown workspace selector")
    )
  }
  object
}

workspace_binding <- function(name, envir) {
  if (!exists(name, envir = envir, inherits = FALSE)) {
    workspace_stale()
  }
  if (bindingIsActive(name, envir)) {
    stop("Active bindings are not evaluated from the Workspace view.", call. = FALSE)
  }
  get(name, envir = envir, inherits = FALSE)
}

# An element name as the Workspace view records it: "" when unnamed.
workspace_name_at <- function(x, at) {
  name <- if (is.character(at)) x[[at]] else names(x)[at]
  if (length(name) != 1L || is.na(name)) "" else name
}

workspace_stale <- function() {
  stop("This Workspace item has changed. Refresh the Workspace view and try again.", call. = FALSE)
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

handle_workspace_view <- function(name, path = list(), jdv_revision = NULL, jdv_address = NULL) {
  # The request can only name the route it expects; the viewer is always the
  # session's own route. Check it before reading the object.
  if (!is.null(jdv_revision) || !is.null(jdv_address)) {
    route <- .sess_env$attach_jdv
    if (
      is.null(jdv_revision) ||
        !isTRUE(route[["revision"]] == jdv_revision) ||
        !identical(route[["address"]], jdv_address)
    ) {
      stop("The jdv viewer route changed before this item could open. Try again.", call. = FALSE)
    }
  }
  object <- workspace_object(name, path)
  title <- name
  for (selector in path) {
    title <- paste0(
      title,
      switch(
        selector$kind,
        index = if (is.null(selector$name) || !nzchar(selector$name)) {
          paste0("[[", selector$value, "]]")
        } else {
          paste0("$", selector$name)
        },
        name = paste0("$", selector$value),
        slot = paste0("@", selector$value)
      )
    )
  }
  # A root item follows its variable like View(<symbol>) does. A nested item
  # does not: the root's binding does not hold the selected child.
  binding <- if (length(path) == 0L) .jdv_track_binding(as.symbol(name), .GlobalEnv)
  .jdv_show(object, title, binding = binding)
}

workspace_format_column <- function(values, truncate = TRUE) {
  if (is.character(values)) {
    return(if (truncate) interactive_preview_text(values) else values)
  }
  # jsonlite's complex formatter rejects the IPC precision setting, digits = NA.
  if (is.complex(values)) {
    formatted <- format(values, trim = TRUE, justify = "none")
    formatted[is.na(values)] <- NA_character_
    return(formatted)
  }
  if (is.list(values) && is.null(dim(values)) && !inherits(values, "POSIXlt")) {
    return(lapply(values, interactive_cell_preview))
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

workspace_format_values <- function(values) {
  # Format before extracting individual elements, which may discard their class.
  formatted <- workspace_format_column(values)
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

workspace_child_summary <- function(object) {
  foreign_str <- workspace_foreign_str(object)
  if (!is.null(foreign_str)) {
    return(foreign_str)
  }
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
      workspace_format_values(values)
    }
    paste0(type, shape, " ", paste(formatted, collapse = " "), if (size > preview_size) " ...")
  } else {
    trimws(try_capture_str(object))
  }
}

get_workspace_children <- function(name, path = list(), start = 1L) {
  tryCatch(
    {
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
      child_count <- if (kind == "index") workspace_child_count(object) else length(child_names)
      start <- max(1L, as.integer(start))
      end <- min(child_count, start + workspace_child_page_size - 1L)
      if (start > end) {
        return(list(children = I(list()), next_start = NULL))
      }
      children <- lapply(seq.int(start, end), function(index) {
        child_name <- if (is.null(child_names)) NULL else child_names[[index]]
        label <- if (kind == "slot") {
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
        }
        if (!is.null(unavailable)) {
          summary <- if (unavailable == "removed") "(removed)" else "(active-binding)"
          return(list(
            str = paste0(label, ": ", summary),
            class = unavailable,
            type = unavailable,
            has_children = FALSE
          ))
        }
        child <- switch(
          kind,
          name = get(child_name, envir = object, inherits = FALSE),
          slot = methods::slot(object, child_name),
          index = object[[index]]
        )
        selector <- if (kind == "index") {
          list(kind = kind, value = index, name = child_name)
        } else {
          list(kind = kind, value = child_name)
        }
        workspace_child_item(child, paste0(label, ": ", workspace_child_summary(child)), selector)
      })
      list(children = I(children), next_start = if (end < child_count) end + 1L else NULL)
    },
    error = function(e) list(children = I(list()), next_start = NULL)
  )
}

handle_hover <- function(expr_str) {
  tryCatch(inspection_hover(expr_str), error = function(e) NULL)
}

handle_complete <- function(expr_str, trigger = NULL) {
  tryCatch(inspection_completion(expr_str, trigger), error = function(e) NULL)
}

unknown_member <- function(name) {
  list(name = name, type = "unknown", str = "")
}

member_info <- function(name, value) {
  list(name = name, type = typeof(value), str = paste0(class(value), collapse = ", "))
}

# .DollarNames() can advertise virtual members. With custom `$` dispatch
# neither the underlying storage nor `[[` tells us what `obj$name` returns.
# Leave these as names instead of running getters for every suggestion.
dollar_members <- function(obj, nms) {
  if (isS4(obj) || (is.object(obj) && has_base_method(obj, "$"))) {
    return(lapply(nms, unknown_member))
  }
  if (is.environment(obj)) {
    return(lapply(nms, function(n) {
      tryCatch(
        {
          if (bindingIsActive(n, obj)) {
            return(unknown_member(n))
          }
          # substitute() avoids forcing a promise but cannot identify one.
          # A literal promise looks like its value. Calls, symbols (including
          # ordinary .GlobalEnv bindings) and other language objects get no
          # type hint because they may be unevaluated expressions.
          value <- do.call(base::substitute, list(as.name(n), obj))
          if (is.language(value)) unknown_member(n) else member_info(n, value)
        },
        error = function(e) unknown_member(n)
      )
    }))
  }
  if (typeof(obj) %in% c("list", "pairlist")) {
    indices <- match(nms, attr(obj, "names", exact = TRUE))
    return(lapply(seq_along(nms), function(i) {
      n <- nms[[i]]
      if (is.na(indices[[i]])) {
        return(unknown_member(n))
      }
      tryCatch(member_info(n, .subset2(obj, indices[[i]])), error = function(e) unknown_member(n))
    }))
  }
  lapply(nms, unknown_member)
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

    if (!is.character(nms)) {
      return(NULL)
    }
    return(dollar_members(obj, unique(nms[!is.na(nms) & nzchar(nms)])))
  }

  if (trigger == "@" && isS4(obj)) {
    nms <- methods::slotNames(obj)
    return(lapply(nms, function(n) {
      tryCatch(member_info(n, methods::slot(obj, n)), error = function(e) unknown_member(n))
    }))
  }

  if (trigger == "@" && inherits(obj, "S7_object") && requireNamespace("S7", quietly = TRUE)) {
    # S7 properties can be computed. Never invoke their getters to list them.
    return(lapply(S7::prop_names(obj), unknown_member))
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

`%||%` <- function(x, y) {
  if (is.null(x)) y else x
}

.jdv_sequential_classes <- c(
  "ArrowTabular",
  "RecordBatchReader",
  "Dataset",
  "arrow_dplyr_query",
  "nanoarrow_array_stream",
  "polars_data_frame",
  "polars_series",
  "polars_lazy_frame"
)

# Only use dimensions of materialized sources for the row-count hint. Asking
# a lazy source for its dimensions can run the query before the stream opens.
.jdv_sequential_nrow <- function(x) {
  if (!inherits(x, c("ArrowTabular", "polars_data_frame"))) {
    return(NULL)
  }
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

# The oldest jdv release whose handle API and protocol sess implements, including
# the view kinds a host declares to jdv_connect().
.jdv_min_version <- "0.1.2"

# Whether the jdv namespace loads and is a supported version. An older
# development build can load but lack parts of the API, such as
# jdv_handle_register(), so the version is checked rather than single functions.
# Direct sess users and existing arf sessions may already have a compatible copy
# on their normal library path. Resolve it once, before publishing capabilities.
.jdv_load_available <- function() {
  if (isNamespaceLoaded("jdv")) {
    return(invisible(.jdv_supported()))
  }
  for (library in .libPaths()) {
    version <- tryCatch(utils::packageVersion("jdv", lib.loc = library), error = function(e) NULL)
    if (!is.null(version) && version >= .jdv_min_version) {
      try(loadNamespace("jdv", lib.loc = library), silent = TRUE)
      break
    }
  }
  invisible(.jdv_supported())
}

.jdv_supported <- function() {
  isNamespaceLoaded("jdv") && package_version(getNamespaceVersion("jdv")) >= .jdv_min_version
}

# Make sure jdv has a persistent connection to the viewer host of the client
# that controls this session now. Control can move to another client, so the
# host is resolved for every view, and a connection that sess opened to another
# host, or with other view kinds, is replaced.
# The view kinds that the host declared with its address are passed on, so jdv
# sends object views only to a host that displays them. An explicit address that
# is not the route's has no declaration.
# A failed connection leaves transports owned by the user untouched.
.jdv_connect <- function(address = NULL) {
  if (!.jdv_supported()) {
    return(FALSE)
  }
  tryCatch(
    {
      connection <- jdv::jdv_connection()
      # The session id tells the connection sess opened from one that the user
      # opened to the same address after disconnecting it.
      owned <- identical(connection$state, "connected") &&
        is.character(.sess_env$jdv_address) &&
        identical(connection$address, .sess_env$jdv_address) &&
        !is.null(connection$session) &&
        identical(connection$session, .sess_env$jdv_session)
      # jdv_connect() can finish cleaning up a closing transport after its peer
      # disconnected. It still refuses a transport that is in use.
      if (!owned && !connection$state %in% c("disconnected", "closing")) {
        return(FALSE)
      }
      route <- .jdv_route()
      view_kinds <- if (is.null(address) || identical(address, route[["address"]])) {
        route[["view_kinds"]]
      }
      address <- address %||% route[["address"]]
      if (!is.character(address) || length(address) != 1L || is.na(address) || !nzchar(address)) {
        return(FALSE)
      }
      if (owned) {
        # The declaration is fixed when the connection starts.
        if (
          identical(address, connection$address) &&
            .jdv_same_view_kinds(view_kinds, .sess_env$jdv_view_kinds)
        ) {
          return(TRUE)
        }
        .jdv_release()
      }
      # An explicit address leaves discovery.json and the `jdv.address` option of
      # other jdv hosts the user may run alone.
      connection <- jdv::jdv_connect(
        address,
        host = if (!is.null(view_kinds)) list(view_kinds = view_kinds)
      )
      .sess_env$jdv_address <- address
      .sess_env$jdv_session <- connection$session
      .sess_env$jdv_view_kinds <- view_kinds
      TRUE
    },
    error = function(e) FALSE
  )
}

# Whether two declarations are the same: both absent, or the same set of kinds.
.jdv_same_view_kinds <- function(a, b) {
  if (is.null(a) || is.null(b)) {
    return(is.null(a) && is.null(b))
  }
  setequal(a, b)
}

# The current route, with the listener `address` and the `view_kinds` it
# declared, or NULL when there is none to use.
# Interactive code is dispatched with the route revision the agent expected; if
# R has not applied that revision, for example because the update failed, the
# applied route may belong to a window that lost control and is not used.
# Known limitation: View() outside dispatched code, such as at the console of an
# adopted arf, has no expected revision and uses whatever route R has applied.
.jdv_route <- function() {
  route <- .sess_env$attach_jdv
  expected <- .sess_env$interactive_jdv_revision
  if (!is.null(expected) && !isTRUE(route[["revision"]] >= expected)) {
    return(NULL)
  }
  route
}

.jdv_route_address <- function() {
  .jdv_route()[["address"]]
}

# Close the connection that .jdv_connect() opened, with all of its views.
.jdv_release <- function() {
  if (is.null(.sess_env$jdv_address)) {
    return(invisible(NULL))
  }
  address <- .sess_env$jdv_address
  session <- .sess_env$jdv_session
  .sess_env$jdv_address <- NULL
  .sess_env$jdv_session <- NULL
  .sess_env$jdv_view_kinds <- NULL
  if (isNamespaceLoaded("jdv")) {
    try(
      {
        connection <- jdv::jdv_connection()
        if (
          identical(connection$address, address) &&
            !is.null(session) &&
            identical(connection$session, session)
        ) {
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
.jdv_track_binding <- function(expression, env) {
  track <- getOption("sess.dataviewer.track", .sess_env$track_variables %||% TRUE)
  if (
    !is.symbol(expression) ||
      !nzchar(as.character(expression)) ||
      !isTRUE(track) ||
      !.jdv_supported()
  ) {
    return(NULL)
  }
  tryCatch(jdv::jdv_binding(expression, env), error = function(e) NULL)
}

# Show `x` with jdv and propagate explicit-open failures.
#
# The title is jdv's display slot: View() with the same title replaces the view
# and increments its generation. Grids are paged so that sorting and filtering
# stay in R. When `binding` names the variable that holds `x`, jdv follows it and
# rebuilds the view as the next generation after the variable is reassigned. jdv
# rejects the binding with a jdv_error if it does not hold `x` (for example
# View(x) called through do.call()); then the view is registered without
# tracking, since View() must not fail because of it. jdv also rejects a binding
# for a value that it opens as an object view, such as a function: object views
# are snapshots, so the retry opens the current value without following the
# variable. Arrow, Polars, and nanoarrow sources are sequential and cannot be
# tracked, so they never get a binding.
#
# jdv checks tracked variables from its own task callback and sends the update
# over the transport itself, so sess needs no task callback of its own for it.
# Only an embedding host that collects jdv_notifications() must call
# jdv_rpc(NULL) first.
.jdv_show <- function(x, title_key, binding = NULL, address = NULL) {
  sequential <- inherits(x, .jdv_sequential_classes)
  row_count <- if (sequential) .jdv_sequential_nrow(x) else NULL
  title <- if (nzchar(title_key)) title_key else NULL
  # Retry with a fixed value if jdv rejects the tracked binding.
  .jdv_show_registered(
    function() {
      if (!is.null(binding) && !sequential) {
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
    if (!.jdv_supported()) {
      stop("A compatible jdv is unavailable in this R session.", call. = FALSE)
    }
    if (is.null(address %||% .jdv_route_address())) {
      stop("No jdv viewer address is available for this request.", call. = FALSE)
    }
    connection <- jdv::jdv_connection()
    if (identical(connection$state, "embedded")) {
      stop("jdv is already in use by an embedded viewer.", call. = FALSE)
    }
    if (
      identical(connection$state, "connected") &&
        !identical(connection$address, .sess_env$jdv_address)
    ) {
      stop("jdv is already connected to another viewer host.", call. = FALSE)
    }
    stop("Could not connect to the jdv viewer.", call. = FALSE)
  }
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
}
