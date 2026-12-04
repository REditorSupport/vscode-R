# Runtime startup is part of connection success, including automatic retries.
local({
  env <- new.env(parent = asNamespace("sess"))
  for (name in c("connect", "runtime_start", ".schedule_reconnect")) {
    fun <- get(name, asNamespace("sess"))
    environment(fun) <- env
    assign(name, fun, env)
  }
  fail <- TRUE
  env$.runtime_add_task_callback <- function(fun, name) {
    sess:::.runtime_add_task_callback(fun, name)
    if (fail && identical(name, "sess.workspace")) stop("injected runtime failure")
  }
  endpoint <- if (.Platform$OS.type == "windows") {
    paste0("\\\\?\\pipe\\", basename(tempfile("sess-startup-")))
  } else {
    tempfile(fileext = ".sock")
  }
  discovery <- tempfile(fileext = ".json")
  writeLines(
    jsonlite::toJSON(list(version = 1L, endpoint = endpoint), auto_unbox = TRUE),
    discovery
  )
  original_discovery <- Sys.getenv("SESS_DISCOVERY_FILE", unset = NA_character_)
  Sys.setenv(SESS_DISCOVERY_FILE = discovery)
  original_view <- utils::View
  original_options <- options()[c("browser", "viewer", "device")]
  original_callbacks <- getTaskCallbackNames()
  original_plot_hook <- getHook("plot.new")
  server <- NULL
  on.exit(
    {
      sess:::.transport_disconnect(silent = TRUE)
      if (!is.null(server)) {
        try(close(server), silent = TRUE)
      }
      unlink(c(discovery, if (.Platform$OS.type != "windows") endpoint))
      if (is.na(original_discovery)) {
        Sys.unsetenv("SESS_DISCOVERY_FILE")
      } else {
        Sys.setenv(SESS_DISCOVERY_FILE = original_discovery)
      }
    },
    add = TRUE
  )

  listen <- function() {
    server <<- processx::conn_create_unix_socket(endpoint, encoding = "")
  }
  # Accept while the client is open, including on Windows named pipes. Drive
  # subsequent retries explicitly instead of starting background poll timers.
  env$poll_connection <- function(...) {
    NULL
  }
  env$.await_attach <- function(con, id, ...) {
    processx::poll(list(server), 1000L)
    processx::conn_accept_unix_socket(server)
    processx::poll(list(server), 1000L)
    line <- processx::conn_read_chars(server)
    request <- jsonlite::fromJSON(trimws(line))
    expect_identical(request$method, "attach")
    expect_identical(request$id, id)
    list(status = "accepted", lines = character(), tail = "")
  }
  close_peer <- function() {
    close(server)
    server <<- NULL
    if (.Platform$OS.type != "windows") unlink(endpoint)
  }
  expect_clean <- function() {
    expect_null(sess:::.sess_env$con)
    state <- sess:::.runtime_state()
    expect_false(isTRUE(state$active))
    for (field in c("hooks", "bindings", "task_callbacks", "options", "s3_methods")) {
      expect_equal(length(state[[field]]), 0L)
    }
    expect_identical(utils::View, original_view)
    expect_identical(options()[names(original_options)], original_options)
    expect_identical(getTaskCallbackNames(), original_callbacks)
    expect_identical(getHook("plot.new"), original_plot_hook)
  }
  opts <- list(use_rstudioapi = FALSE, plot_backend = "standard")
  listen()
  expect_error(do.call(env$connect, c(list(endpoint = endpoint), opts)), "injected runtime failure")
  close_peer() # Transport connected and sent attach before runtime failed.
  expect_clean()

  callbacks <- list()
  schedule <- function(callback, delay) {
    callbacks[[length(callbacks) + 1L]] <<- callback
  }
  tick <- function() {
    callback <- callbacks[[1L]]
    callbacks <<- callbacks[-1L]
    callback()
  }
  settings <- list(path = discovery, endpoint = "old", options = opts)
  env$.schedule_reconnect(settings, schedule = schedule)
  listen()
  tick()
  close_peer()
  expect_clean()
  expect_equal(length(callbacks), 1L)

  fail <- FALSE
  listen()
  tick()
  expect_false(is.null(sess:::.sess_env$con))
  expect_true(isTRUE(sess:::.runtime_state()$active))
  expect_equal(length(callbacks), 0L)
  expect_equal(sum(getTaskCallbackNames() == "sess.workspace"), 1L)

  close_peer()
  listen()
  expect_true(isTRUE(do.call(env$connect, c(list(endpoint = endpoint), opts))))
  close_peer()
})

for (reject in c(FALSE, TRUE)) {
  local({
    # Managed startup retries the same endpoint after a missing acknowledgement.
    # Managed startup stops automatic retries after an explicit rejection.
    env <- new.env(parent = asNamespace("sess"))
    for (name in c("connect", ".schedule_reconnect")) {
      fun <- get(name, asNamespace("sess"))
      environment(fun) <- env
      assign(name, fun, env)
    }
    endpoint <- if (.Platform$OS.type == "windows") {
      paste0("\\\\?\\pipe\\", basename(tempfile("sess-retry-")))
    } else {
      tempfile(fileext = ".sock")
    }
    discovery <- tempfile(fileext = ".json")
    writeLines(
      jsonlite::toJSON(list(version = 1L, endpoint = endpoint), auto_unbox = TRUE),
      discovery
    )
    saved_env <- Sys.getenv(c("SESS_DISCOVERY_FILE", "SESS_ENDPOINT"), unset = NA_character_)
    Sys.setenv(SESS_DISCOVERY_FILE = discovery)
    Sys.unsetenv("SESS_ENDPOINT")
    states <- logical()
    saved_options <- options(
      vscodeR.terminalStartup = list(
        pid = Sys.getpid(),
        file = paste0(discovery, ".startup"),
        endpoint = endpoint,
        run = function(endpoint, setup) {
          result <- setup()
          states <<- c(states, isTRUE(result))
          result
        }
      )
    )

    server <- function() {
      processx::conn_create_unix_socket(endpoint, encoding = "")
    }
    peer <- server()
    close_peer <- function() {
      if (!is.null(peer)) {
        close(peer)
        peer <<- NULL
        if (.Platform$OS.type != "windows") unlink(endpoint)
      }
    }
    on.exit({
      sess:::.transport_disconnect(silent = TRUE)
      close_peer()
      unlink(discovery)
      options(saved_options)
      for (key in names(saved_env)) {
        if (is.na(saved_env[[key]])) {
          Sys.unsetenv(key)
        } else {
          do.call(Sys.setenv, as.list(saved_env[key]))
        }
      }
    })

    callbacks <- list()
    schedule_retry <- function(callback, delay) {
      callbacks[[length(callbacks) + 1L]] <<- callback
    }
    env$.schedule_reconnect <- local({
      reconnect <- env$.schedule_reconnect
      function(
        settings,
        generation = sess:::.sess_env$transport_generation,
        schedule = schedule_retry,
        delay = 1
      ) {
        reconnect(settings, generation, schedule, delay)
      }
    })

    attempts <- 0L
    env$poll_connection <- function(...) {
      NULL
    }
    env$.await_attach <- function(...) {
      attempts <<- attempts + 1L
      processx::poll(list(peer), 1000L)
      processx::conn_accept_unix_socket(peer)
      if (attempts == 1L) {
        return(list(status = "failed", message = "Timed out waiting for acknowledgement."))
      }
      if (reject) {
        return(list(status = "rejected", message = "Bad metadata"))
      }
      list(status = "accepted", lines = character(), tail = "")
    }
    attempt <- function() {
      env$connect(use_rstudioapi = FALSE, plot_backend = "standard")
    }
    expect_false(getOption("vscodeR.terminalStartup")$run(endpoint, attempt))
    expect_identical(states, FALSE)
    expect_null(sess:::.sess_env$reconnect)
    expect_length(callbacks, 1L)
    close_peer()
    peer <- server()
    retry <- callbacks[[1L]]
    callbacks <- list()
    retry()
    expect_identical(attempts, 2L)
    expect_length(callbacks, 0L)
    expect_identical(states, c(FALSE, !reject))
    if (reject) {
      expect_null(sess:::.sess_env$con)
      expect_null(sess:::.sess_env$reconnect)
    } else {
      expect_identical(sess:::.sess_env$reconnect$endpoint, endpoint)
    }
  })
}
