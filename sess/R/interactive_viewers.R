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

.interactive_store_handle <- function(handle) {
  store <- .interactive_handle_store()
  .sess_env$interactive_handle_seq <- .sess_env$interactive_handle_seq + 1L
  id <- paste0("h", .sess_env$interactive_handle_seq)
  assign(id, list(handle = handle), envir = store)
  .sess_env$interactive_handle_order <- c(.sess_env$interactive_handle_order, id)
  while (length(.sess_env$interactive_handle_order) > .interactive_handle_limit) {
    .interactive_handle_close(.sess_env$interactive_handle_order[[1L]])
  }
  id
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
      id <- .interactive_store_handle(handle)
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

.interactive_viewer_value <- function(value) {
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
  FALSE
}
