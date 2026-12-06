# Workspace summaries preserve class-specific display for scalar values.
local({
  registerS3method(
    "[",
    "listview_number",
    function(x, ...) structure(NextMethod(), class = class(x), unit = attr(x, "unit"))
  )
  registerS3method(
    "format",
    "listview_number",
    function(x, ...) paste0(attr(x, "unit"), ":", sprintf("%.9f", as.numeric(x)))
  )
  registerS3method(
    "[",
    "listview_label",
    function(x, ...) structure(NextMethod(), class = class(x))
  )
  registerS3method("format", "listview_label", function(x, ...) paste0("ID:", as.character(x)))
  class_env <- environment()
  methods::setClass("listview_s4_number", contains = "numeric", where = class_env)
  methods::setMethod(
    "[",
    "listview_s4_number",
    function(x, i, j, ..., drop = TRUE) methods::new("listview_s4_number", as.numeric(x)[i]),
    where = class_env
  )
  registerS3method("format", "listview_s4_number", function(x, ...) {
    paste0("S4:", sprintf("%.9f", as.numeric(x)))
  })
  on.exit(
    {
      methods::removeMethod("[", "listview_s4_number", where = class_env)
      methods::removeClass("listview_s4_number", where = class_env)
      rm(
        list = c(
          "[.listview_number",
          "format.listview_number",
          "format.listview_s4_number",
          "[.listview_label",
          "format.listview_label"
        ),
        envir = get(".__S3MethodsTable__.", asNamespace("base"))
      )
    },
    add = TRUE
  )

  cases <- list(
    S3 = structure(c(1.234567891, NA_real_), class = "listview_number", unit = "USD"),
    S4 = methods::new("listview_s4_number", c(1.234567891, NA_real_)),
    difftime = as.difftime(c(60, NA), units = "secs"),
    factor = factor(c("first", NA)),
    date = as.Date(c("2026-01-01", NA)),
    character_class = structure(c("001", NA_character_), class = "listview_label"),
    complex = c(1 + 2i, NA_complex_)
  )
  if (requireNamespace("bit64", quietly = TRUE)) {
    cases$integer64 <- bit64::as.integer64(c("9007199254740993", NA))
  }
  for (name in names(cases)) {
    values <- cases[[name]]
    original <- serialize(values, NULL)
    labels <- sess:::workspace_format_values(values)
    expect_length(labels, length(values), info = name)
    expect_true(is.character(labels), info = name)
    expect_identical(serialize(values, NULL), original, info = name)
    expect_true(grepl(labels[[1L]], sess:::workspace_child_summary(values[1L]), fixed = TRUE))
  }
})
