# A terminal that attaches again, for example after a window reload, takes the
# managed tool consent directory of the host that accepted it.
expect_true(sess:::.valid_attach_result(list(jdv = NULL, tools = list(consent_directory = "/c"))))
expect_true(sess:::.valid_attach_result(list(jdv = NULL, tools = list(consent_directory = NULL))))
expect_false(sess:::.valid_attach_result(list(jdv = NULL, tools = list())))
expect_false(sess:::.valid_attach_result(list(jdv = NULL, tools = list(consent_directory = 1L))))
expect_false(sess:::.valid_attach_result(list(jdv = NULL, tools = TRUE)))
expect_false(sess:::.valid_attach_result(list(jdv = NULL, tools = "/c")))

local({
  if (!requireNamespace("processx", quietly = TRUE) || .Platform$OS.type == "windows") {
    return(invisible(NULL))
  }
  runtime <- sess:::.sess_env
  previous_tools <- runtime$jdv_tools
  on.exit(
    {
      sess:::.transport_disconnect(silent = TRUE)
      runtime$jdv_tools <- previous_tools
    },
    add = TRUE
  )
  sess:::.configure_jdv_tools(list(
    tool_root = "/tools",
    consent_directory = "/retired-consent",
    library_helper = "/library.R",
    consent_helper = "/consent.R",
    prepare_helper = "/prepare.R"
  ))

  env <- new.env(parent = asNamespace("sess"))
  fun <- get("connect", asNamespace("sess"))
  environment(fun) <- env
  assign("connect", fun, env)
  env$interactive <- function() {
    TRUE
  }
  server <- NULL
  result <- NULL
  env$.await_attach <- function(con, id) {
    processx::poll(list(server), 1000L)
    processx::conn_accept_unix_socket(server)
    processx::poll(list(server), 1000L)
    request <- jsonlite::fromJSON(processx::conn_read_chars(server))
    ack <- list(jsonrpc = "2.0", id = request$id, result = result)
    bytes <- charToRaw(paste0(sess:::ipc_json(ack), "\n"))
    while (length(bytes)) {
      bytes <- processx::conn_write(server, bytes)
    }
    sess:::.await_attach(con, id)
  }
  attach_with <- function(ack_result) {
    result <<- ack_result
    path <- tempfile(fileext = ".sock")
    server <<- processx::conn_create_unix_socket(path, encoding = "")
    on.exit(
      {
        sess:::.transport_disconnect(silent = TRUE)
        close(server)
        unlink(path)
      },
      add = TRUE
    )
    capture.output(env$connect(endpoint = path, use_rstudioapi = FALSE, plot_backend = "standard"))
  }

  attach_with(list(jdv = NULL, tools = list(consent_directory = "/current-consent")))
  expect_identical(runtime$jdv_tools$consent_directory, "/current-consent")
  # A host without its own consent service never prompts.
  attach_with(list(jdv = NULL, tools = list(consent_directory = NULL)))
  expect_identical(runtime$jdv_tools$consent_directory, "")
  # Interactive hosts send no tool settings; the configured ones stay.
  runtime$jdv_tools$consent_directory <- "/interactive-consent"
  attach_with(list(jdv = NULL))
  expect_identical(runtime$jdv_tools$consent_directory, "/interactive-consent")
})
