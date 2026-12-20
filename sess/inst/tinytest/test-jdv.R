local({
  # The fallback dim() method records calls even if the row-count helper
  # catches an error. The fixture needs no producer packages.
  dim_calls <- 0L
  method <- "dim.sess_test_lazy_source"
  assign(
    method,
    function(x) {
      dim_calls <<- dim_calls + 1L
      stop("Dimensions require running the query")
    },
    envir = .GlobalEnv
  )
  on.exit(rm(list = method, envir = .GlobalEnv))

  for (class_name in c("Dataset", "arrow_dplyr_query", "polars_lazy_frame")) {
    source <- structure(list(), class = c(class_name, "sess_test_lazy_source"))
    expect_null(sess:::.jdv_sequential_nrow(source))
  }
  expect_identical(dim_calls, 0L)
})

# The view kinds a host declares with its address reach jdv as a character
# vector, or not at all when the declaration is missing or malformed.
local({
  kinds <- sess:::.jdv_route_view_kinds
  expect_identical(kinds(list("grid", "tree", "object")), c("grid", "tree", "object"))
  expect_identical(kinds(c("tree", "grid", "grid")), c("tree", "grid"))
  expect_null(kinds(NULL))
  expect_null(kinds(list()))
  expect_null(kinds(list("grid", "object")))
  expect_null(kinds(list("grid", "tree", "")))
  expect_null(kinds(list("grid", "tree", 1)))
  expect_null(kinds("grid, tree"))
  # A JSON object is not a list of kinds.
  expect_null(kinds(list(a = "grid", b = "tree", c = "object")))
})

# View() uses jdv over a persistent connection to the viewer host when jdv is installed.
if (!requireNamespace("jdv", quietly = TRUE)) {
  exit_file("jdv is not installed")
}
if (!sess:::.jdv_supported()) {
  # An installed jdv older than the supported release keeps the sess data viewer.
  expect_false(sess:::.jdv_connect())
  exit_file("jdv is older than the supported release")
}

local({
  ns <- asNamespace("sess")
  runtime <- sess:::.sess_env
  previous_con <- runtime$con
  previous_attach_jdv <- runtime$attach_jdv
  session_server <- NULL
  previous_plot_path <- runtime$latest_plot_path
  previous_interactive_connected <- runtime$interactive_connected
  pipe <- processx::conn_create_pipepair()
  host <- NULL
  on.exit(
    {
      if (is.null(session_server)) {
        sess:::runtime_stop()
      } else {
        sess:::.transport_disconnect(silent = TRUE)
        close(session_server)
        if (.Platform$OS.type != "windows") unlink(endpoint)
      }
      jdv::jdv_disconnect()
      runtime$con <- previous_con
      runtime$attach_jdv <- previous_attach_jdv
      runtime$latest_plot_path <- previous_plot_path
      runtime$interactive_connected <- previous_interactive_connected
      if (!is.null(host)) {
        host$kill()
      }
      lapply(pipe, close)
    },
    add = TRUE
  )
  runtime$con <- pipe[[2L]]
  # The standard plot backend needs the path that connect() normally sets.
  if (is.null(runtime$latest_plot_path)) {
    runtime$latest_plot_path <- tempfile(fileext = ".png")
  }
  sess:::runtime_start(use_rstudioapi = FALSE, plot_backend = "standard")

  set_address <- function(address) {
    runtime$attach_jdv <- if (!is.null(address)) list(address = address)
  }
  read_messages <- function() {
    peer <- if (is.null(session_server)) pipe[[1L]] else session_server
    messages <- strsplit(processx::conn_read_chars(peer), "\n", fixed = TRUE)[[1L]]
    lapply(messages[nzchar(messages)], jsonlite::fromJSON, simplifyVector = FALSE)
  }
  sample <- data.frame(x = c(2, 1, NA), y = c("b", "a", "c"))

  # Only sources with an inexpensive, known row count get a hint. Readers and
  # malformed counts remain unknown without consuming a stream.
  table <- structure(sample, class = c("Table", "ArrowTabular", class(sample)))
  batch <- structure(sample, class = c("RecordBatch", "ArrowTabular", class(sample)))
  method_name <- "dim.polars_data_frame"
  had_method <- exists(method_name, envir = .GlobalEnv, inherits = FALSE)
  old_method <- if (had_method) get(method_name, envir = .GlobalEnv) else NULL
  assign(method_name, function(x) x$height, envir = .GlobalEnv)
  on.exit(
    {
      if (had_method) {
        assign(method_name, old_method, envir = .GlobalEnv)
      } else if (exists(method_name, envir = .GlobalEnv, inherits = FALSE)) {
        rm(list = method_name, envir = .GlobalEnv)
      }
    },
    add = TRUE
  )
  expect_identical(sess:::.jdv_sequential_nrow(table), 3)
  expect_identical(sess:::.jdv_sequential_nrow(batch), 3)
  polars <- structure(list(height = 4), class = "polars_data_frame")
  expect_identical(sess:::.jdv_sequential_nrow(polars), 4)
  for (invalid in list(NA_real_, Inf, -Inf, -1, 1.5, "3", 1 + 1i)) {
    polars <- structure(list(height = invalid), class = "polars_data_frame")
    expect_null(sess:::.jdv_sequential_nrow(polars))
  }
  expect_null(sess:::.jdv_sequential_nrow(structure(list(), class = "RecordBatchReader")))
  if (requireNamespace("arrow", quietly = TRUE)) {
    expect_identical(sess:::.jdv_sequential_nrow(arrow::arrow_table(x = 1:3)), 3)
  }
  if (requireNamespace("polars", quietly = TRUE)) {
    expect_identical(sess:::.jdv_sequential_nrow(polars::pl$DataFrame(x = 1:3)), 3)
  }
  if (requireNamespace("nanoarrow", quietly = TRUE)) {
    expect_null(sess:::.jdv_sequential_nrow(nanoarrow::as_nanoarrow_array_stream(sample)))
  }

  # Without a transport, or with an unreachable one, View() falls back and leaves jdv alone.
  set_address(NULL)
  expect_false(sess:::.jdv_connect())
  set_address("tcp://127.0.0.1:1")
  expect_false(sess:::.jdv_connect())
  expect_identical(jdv::jdv_connection()$state, "disconnected")
  expect_null(runtime$jdv_address)
  expect_error(utils::View(sample), "jdv viewer")

  # An embedded session of another jdv user is never taken over.
  jdv::jdv_register(sample)
  expect_identical(jdv::jdv_connection()$state, "embedded")
  set_address("tcp://127.0.0.1:1")
  expect_false(sess:::.jdv_connect())
  expect_error(utils::View(sample), "embedded viewer")
  expect_identical(jdv::jdv_connection()$state, "embedded")
  jdv::jdv_disconnect()

  # A minimal viewer host: it records every line that jdv sends, over one
  # connection after another.
  received <- tempfile(fileext = ".jsonl")
  port <- NULL
  for (candidate in sample(20000:60000, 20L)) {
    host <- processx::process$new(
      file.path(R.home("bin"), "Rscript"),
      c(
        "--vanilla",
        "-e",
        "
      args <- commandArgs(TRUE)
      server <- serverSocket(as.integer(args[1L]))
      repeat {
        connection <- socketAccept(server, blocking = TRUE, open = 'r+')
        repeat {
          line <- readLines(connection, n = 1L)
          if (!length(line)) break
          cat(line, '\\n', file = args[2L], append = TRUE, sep = '')
        }
        close(connection)
      }
    ",
        candidate,
        received
      ),
      stderr = "|"
    )
    Sys.sleep(1)
    if (host$is_alive()) {
      port <- candidate
      break
    }
  }
  if (is.null(port)) {
    exit_file("no free TCP port for the viewer host")
  }
  address <- sprintf("tcp://127.0.0.1:%d", port)
  endpoint <- if (.Platform$OS.type == "windows") {
    paste0("\\\\?\\pipe\\", basename(tempfile("sess-attach-")))
  } else {
    tempfile(fileext = ".sock")
  }
  session_server <- processx::conn_create_unix_socket(endpoint, encoding = "")
  env <- new.env(parent = ns)
  env$connect <- sess::connect
  environment(env$connect) <- env
  send <- function(message) {
    bytes <- charToRaw(paste0(sess:::ipc_json(message), "\n"))
    while (length(bytes)) {
      bytes <- processx::conn_write(session_server, bytes)
    }
  }
  env$.await_attach <- function(con, id) {
    processx::poll(list(session_server), 1000L)
    processx::conn_accept_unix_socket(session_server)
    processx::poll(list(session_server), 1000L)
    request <- read_messages()[[1L]]
    expect_identical(request$id, id)
    expect_identical(request$method, "attach")
    send(list(
      jsonrpc = "2.0",
      id = id,
      result = list(jdv = list(address = address, view_kinds = list("grid", "tree", "object")))
    ))
    sess:::.await_attach(con, id)
  }
  # Leave the pre-attach pipe under the fixture's ownership.
  runtime$con <- NULL
  expect_true(env$connect(endpoint, use_rstudioapi = FALSE, plot_backend = "standard"))
  expect_identical(runtime$attach_jdv$address, address)
  expect_identical(runtime$attach_jdv$view_kinds, c("grid", "tree", "object"))
  host_messages <- function(n, timeout = 10) {
    deadline <- Sys.time() + timeout
    repeat {
      lines <- if (file.exists(received)) readLines(received, warn = FALSE) else character()
      if (length(lines) >= n || Sys.time() > deadline) {
        break
      }
      Sys.sleep(0.05)
    }
    lapply(lines, jsonlite::fromJSON, simplifyVector = FALSE)
  }
  opens <- function() {
    Filter(function(message) identical(message$method, "view/open"), host_messages(0L))
  }

  # A loadable jdv older than the supported release keeps the sess data viewer,
  # even with a reachable viewer host.
  local({
    supported_version <- ns$.jdv_min_version
    set_min_version <- function(version) {
      unlockBinding(".jdv_min_version", ns)
      assign(".jdv_min_version", version, envir = ns)
      lockBinding(".jdv_min_version", ns)
    }
    set_min_version("999.0.0")
    on.exit(set_min_version(supported_version))
    expect_false(sess:::.jdv_connect())
    expect_error(utils::View(sample), "compatible jdv")
    expect_identical(jdv::jdv_connection()$state, "disconnected")
    expect_null(runtime$jdv_address)
  })

  request_view <- function(method, params) {
    id <- "view-request"
    send(list(jsonrpc = "2.0", id = id, method = method, params = params))
    deadline <- Sys.time() + 5
    repeat {
      later::run_now(0.05)
      messages <- read_messages()
      expect_false(any(vapply(
        messages,
        function(message) identical(message$method, "jdv/address"),
        logical(1L)
      )))
      reply <- Filter(function(message) identical(message$id, id), messages)
      if (length(reply) || Sys.time() >= deadline) {
        break
      }
    }
    expect_identical(length(reply), 1L)
    expect_true(isTRUE(reply[[1L]]$result))
  }
  # The first workspace view uses the address from attach.
  workspace_name <- basename(tempfile("jdv_workspace_"))
  assign(workspace_name, sample, envir = .GlobalEnv)
  on.exit(rm(list = workspace_name, envir = .GlobalEnv), add = TRUE)
  expect_identical(jdv::jdv_connection()$state, "disconnected")
  request_view("workspace_view", list(name = workspace_name))
  host_messages(2L)
  expect_identical(opens()[[1L]]$params$title, workspace_name)

  workspace_list <- paste0(workspace_name, "_list")
  assign(workspace_list, list(df = sample), envir = .GlobalEnv)
  on.exit(rm(list = workspace_list, envir = .GlobalEnv), add = TRUE)
  request_view(
    "workspace_view",
    list(name = workspace_list, path = list(list(kind = "index", value = 1L, name = "df")))
  )
  host_messages(3L)
  expect_identical(opens()[[2L]]$params$title, paste0(workspace_list, "$df"))
  utils::View(sample)
  messages <- host_messages(4L)
  expect_identical(messages[[1L]]$method, "hello")
  expect_identical(messages[[1L]]$params$producer$name, "jdv")
  # The connection declares the view kinds that the host declared with its address.
  expect_true("object" %in% unlist(messages[[1L]]$params$view_kinds))
  expect_identical(runtime$jdv_address, address)
  expect_identical(runtime$jdv_view_kinds, c("grid", "tree", "object"))
  connection <- jdv::jdv_connection()
  expect_identical(connection$state, "connected")
  expect_true(connection$persistent)
  expect_identical(connection$address, address)

  # A successful registration publishes its row count to the session client.
  expect_true(sess:::.jdv_show_registered(
    function() list(id = "row-count-view", generation = 7L),
    address,
    3
  ))
  row_count_messages <- read_messages()
  row_count_message <- Filter(
    function(message) identical(message$method, "jdv/rowCount"),
    row_count_messages
  )
  expect_length(row_count_message, 1L)
  expect_identical(row_count_message[[1L]]$params$view, "row-count-view")
  expect_equal(row_count_message[[1L]]$params$generation, 7)
  expect_equal(row_count_message[[1L]]$params$nrow, 3)
  expect_identical(row_count_message[[1L]]$params$address, address)

  # A client notification failure does not undo a successful registration.
  original_notify_client <- ns$notify_client
  unlockBinding("notify_client", ns)
  assign("notify_client", function(...) stop("client is unavailable"), envir = ns)
  lockBinding("notify_client", ns)
  expect_true(sess:::.jdv_show_registered(
    function() list(id = "row-count-view", generation = 7L),
    address,
    3
  ))
  unlockBinding("notify_client", ns)
  assign("notify_client", original_notify_client, envir = ns)
  lockBinding("notify_client", ns)

  # Data frames are paged and titled by their expression.
  open <- opens()[[3L]]$params
  expect_identical(open$kind, "grid")
  expect_identical(open$access, "random")
  expect_identical(open$encoding, "jdv-json")
  expect_identical(open$collation, "C")
  expect_identical(open$title, "sample")
  expect_identical(open$generation, 1L)

  # The same title replaces the view and increments its generation.
  utils::View(sample)
  host_messages(5L)
  reopened <- opens()[[4L]]$params
  expect_identical(reopened$view, open$view)
  expect_identical(reopened$generation, 2L)

  # Lists open as trees on the same connection.
  nested <- list(a = 1:3, df = sample)
  utils::View(nested)
  host_messages(6L)
  tree <- opens()[[5L]]$params
  expect_identical(tree$kind, "tree")
  expect_identical(tree$title, "nested")

  # Arrow data is a forward-only stream on the same connection.
  if (requireNamespace("nanoarrow", quietly = TRUE)) {
    utils::View(nanoarrow::as_nanoarrow_array_stream(sample), "stream")
    host_messages(7L)
    stream <- opens()[[6L]]$params
    expect_identical(stream$access, "sequential")
    expect_identical(stream$title, "stream")
    stream_notifications <- read_messages()
    expect_false(any(vapply(
      stream_notifications,
      function(message) identical(message$method, "jdv/rowCount"),
      logical(1L)
    )))
  }

  # View(<symbol>) follows the variable on R 4.6.0 or later, and never on older R.
  generations <- function(title) {
    vapply(
      Filter(function(open) identical(open$title, title), lapply(opens(), `[[`, "params")),
      function(open) open$generation,
      integer(1L)
    )
  }
  wait_generations <- function(title, n, timeout = 5) {
    deadline <- Sys.time() + timeout
    repeat {
      jdv::jdv_rpc(NULL)
      found <- generations(title)
      if (length(found) >= n || Sys.time() > deadline) {
        break
      }
      Sys.sleep(0.05)
    }
    found
  }
  tracking <- data.frame(a = 1:3)
  expect_identical(
    sess:::.jdv_track_binding(quote(tracking), environment()),
    if (getRversion() >= "4.6.0") list(name = "tracking", env = environment())
  )
  expect_null(sess:::.jdv_track_binding(quote(head(tracking)), environment()))
  expect_null(sess:::.jdv_track_binding(quote(no_such_variable_for_sess), environment()))
  options(sess.dataviewer.track = FALSE)
  expect_null(sess:::.jdv_track_binding(quote(tracking), environment()))
  options(sess.dataviewer.track = NULL)

  # The connect() setting turns tracking off; the R option overrides it.
  sess_env <- sess:::.sess_env
  setting <- sess_env$track_variables
  sess_env$track_variables <- FALSE
  expect_null(sess:::.jdv_track_binding(quote(tracking), environment()))
  options(sess.dataviewer.track = TRUE)
  expect_identical(
    sess:::.jdv_track_binding(quote(tracking), environment()),
    if (getRversion() >= "4.6.0") list(name = "tracking", env = environment())
  )
  options(sess.dataviewer.track = NULL)
  sess_env$track_variables <- TRUE
  expect_identical(
    sess:::.jdv_track_binding(quote(tracking), environment()),
    if (getRversion() >= "4.6.0") list(name = "tracking", env = environment())
  )
  sess_env$track_variables <- setting

  utils::View(tracking)
  expect_identical(wait_generations("tracking", 1L), 1L)
  tracking <- transform(tracking, b = a * 2L)
  if (getRversion() >= "4.6.0") {
    expect_identical(wait_generations("tracking", 2L), 1:2)
    # Assigning the same object again changes nothing.
    tracking <- tracking
    expect_identical(wait_generations("tracking", 3L, timeout = 0.5), 1:2)
  } else {
    expect_identical(wait_generations("tracking", 2L, timeout = 0.5), 1L)
  }

  # A Workspace root item follows its variable like View(<symbol>); a nested
  # item stays fixed.
  assign("workspace_tracking", data.frame(a = 1:3), envir = .GlobalEnv)
  assign("workspace_nested", list(df = data.frame(a = 1:3)), envir = .GlobalEnv)
  on.exit(rm(list = c("workspace_tracking", "workspace_nested"), envir = .GlobalEnv), add = TRUE)
  request_view("workspace_view", list(name = "workspace_tracking"))
  request_view(
    "workspace_view",
    list(name = "workspace_nested", path = list(list(kind = "index", value = 1L, name = "df")))
  )
  expect_identical(wait_generations("workspace_tracking", 1L), 1L)
  expect_identical(wait_generations("workspace_nested$df", 1L), 1L)
  assign("workspace_tracking", data.frame(a = 4:6), envir = .GlobalEnv)
  assign("workspace_nested", list(df = data.frame(a = 4:6)), envir = .GlobalEnv)
  expect_identical(
    wait_generations("workspace_tracking", 2L, timeout = if (getRversion() >= "4.6.0") 5 else 0.5),
    if (getRversion() >= "4.6.0") 1:2 else 1L
  )
  expect_identical(wait_generations("workspace_nested$df", 2L, timeout = 0.5), 1L)

  # The opt-out and expressions that are not a single variable stay fixed.
  options(sess.dataviewer.track = FALSE)
  fixed <- data.frame(a = 1:3)
  utils::View(fixed)
  options(sess.dataviewer.track = NULL)
  utils::View(head(fixed), "head")
  fixed <- transform(fixed, b = a * 2L)
  expect_identical(wait_generations("fixed", 2L, timeout = 0.5), 1L)
  expect_identical(wait_generations("head", 2L, timeout = 0.5), 1L)

  # A binding that does not hold the object is dropped instead of failing View().
  expect_true(sess:::.jdv_show(fixed, "mismatch", list(name = "tracking", env = environment())))
  expect_identical(wait_generations("mismatch", 1L), 1L)

  # Sequential sources cannot be tracked, so no binding is passed for them.
  if (requireNamespace("nanoarrow", quietly = TRUE)) {
    stream <- nanoarrow::as_nanoarrow_array_stream(data.frame(a = 1:3))
    expect_true(sess:::.jdv_show(stream, "arrow", list(name = "stream", env = environment())))
    expect_identical(wait_generations("arrow", 1L), 1L)
  }

  # Functions open as object views with their source. jdv cannot follow them, so
  # View(<symbol>) retries without the binding and opens the view once.
  viewed_function <- function(x) {
    x + 1
  }
  utils::View(viewed_function)
  expect_identical(wait_generations("viewed_function", 2L, timeout = 1), 1L)
  object_view <- Filter(
    function(open) identical(open$title, "viewed_function"),
    lapply(opens(), `[[`, "params")
  )[[1L]]
  expect_identical(object_view$kind, "object")
  expect_identical(object_view$access, "snapshot")
  expect_identical(object_view$representations[[1L]]$type, "jdv.source")
  expect_identical(object_view$representations[[1L]]$metadata$language, "r")
  expect_true(grepl("x + 1", object_view$representations[[1L]]$data, fixed = TRUE))
  # A method inside an environment opens from the Workspace view the same way.
  methods_env <- new.env()
  methods_env$method <- function() {
    "method body"
  }
  assign("workspace_methods", methods_env, envir = .GlobalEnv)
  on.exit(rm(list = "workspace_methods", envir = .GlobalEnv), add = TRUE)
  request_view(
    "workspace_view",
    list(name = "workspace_methods", path = list(list(kind = "name", value = "method")))
  )
  expect_identical(wait_generations("workspace_methods$method", 1L), 1L)
  method_view <- Filter(
    function(open) identical(open$title, "workspace_methods$method"),
    lapply(opens(), `[[`, "params")
  )[[1L]]
  expect_identical(method_view$kind, "object")

  # The declaration is fixed when a connection starts, so a host that changes it,
  # here to none, gets a new connection, and an unchanged one, in any order,
  # keeps it.
  configured <- runtime$attach_jdv
  declared_session <- jdv::jdv_connection()$session
  runtime$attach_jdv$view_kinds <- c("object", "tree", "grid")
  expect_true(sess:::.jdv_connect())
  expect_identical(jdv::jdv_connection()$session, declared_session)
  runtime$attach_jdv <- list(address = address)
  hellos <- function() {
    Filter(function(message) identical(message$method, "hello"), host_messages(0L))
  }
  expect_length(hellos(), 1L)
  utils::View(viewed_function, "undeclared")
  wait_generations("undeclared", 1L)
  expect_false(identical(jdv::jdv_connection()$session, declared_session))
  expect_null(runtime$jdv_view_kinds)
  # The new connection does not declare object views, so the function opens as a tree.
  expect_length(hellos(), 2L)
  expect_false("object" %in% unlist(hellos()[[2L]]$params$view_kinds))
  undeclared <- Filter(
    function(open) identical(open$title, "undeclared"),
    lapply(opens(), `[[`, "params")
  )
  expect_identical(undeclared[[1L]]$kind, "tree")
  runtime$attach_jdv <- configured

  # A connection that the user opens to the same address after disconnecting the
  # one of sess is not taken over or closed.
  jdv::jdv_disconnect()
  user_session <- jdv::jdv_connect(address)$session
  expect_false(sess:::.jdv_connect())
  expect_identical(jdv::jdv_connection()$session, user_session)
  sess:::.jdv_release()
  expect_identical(jdv::jdv_connection()$session, user_session)
  jdv::jdv_disconnect()

  runtime$attach_jdv <- list(unavailable = list(code = "listener_failed", message = "No listener"))
  expect_false(sess:::.jdv_connect())
  runtime$attach_jdv <- configured
  expect_true(sess:::.jdv_connect())
  expect_identical(jdv::jdv_connection()$state, "connected")
  # Disconnecting clears the attach address and releases the owned jdv connection.
  sess:::.transport_disconnect(silent = TRUE)
  expect_null(runtime$attach_jdv)
  expect_identical(jdv::jdv_connection()$state, "disconnected")
  expect_null(runtime$jdv_address)
})
