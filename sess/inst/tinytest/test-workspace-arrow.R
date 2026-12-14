# Arrow tables and datasets are R6 environments: report dim without materializing data.
local({
  names <- c(
    "workspace_arrow_fake",
    "workspace_arrow_broken",
    "workspace_arrow_table",
    "workspace_arrow_dataset",
    "workspace_arrow_csv"
  )
  on.exit(rm(list = intersect(names, ls(.GlobalEnv, all.names = TRUE)), envir = .GlobalEnv))
  registerS3method("dim", "sess_arrow_fake", function(x) c(5, 2), envir = baseenv())
  registerS3method("dim", "sess_arrow_broken", function(x) stop("boom"), envir = baseenv())

  fake <- new.env()
  fake$format <- list(type = "parquet")
  class(fake) <- c("sess_arrow_fake", "Dataset", "ArrowObject", "R6")
  assign(names[[1L]], fake, .GlobalEnv)

  broken <- new.env()
  class(broken) <- c("sess_arrow_broken", "Table", "ArrowTabular", "ArrowObject", "R6")
  assign(names[[2L]], broken, .GlobalEnv)

  csv <- new.env()
  csv$format <- list(type = "csv")
  class(csv) <- c("sess_arrow_fake", "Dataset", "ArrowObject", "R6")
  assign("workspace_arrow_csv", csv, .GlobalEnv)

  if (requireNamespace("arrow", quietly = TRUE)) {
    assign(names[[3L]], arrow::arrow_table(x = 1:3, y = letters[1:3]), .GlobalEnv)
    path <- tempfile(fileext = ".parquet")
    on.exit(unlink(path), add = TRUE)
    arrow::write_parquet(arrow::arrow_table(x = 1:10), path)
    assign(names[[4L]], arrow::open_dataset(path, format = "parquet"), .GlobalEnv)
  }

  objs <- sess:::get_workspace_data()$globalenv
  expect_equal(objs[[names[[1L]]]]$dim, c(5, 2))
  expect_identical(objs[[names[[1L]]]]$str, "sess_arrow_fake: 5 x 2")
  expect_null(objs$workspace_arrow_csv$dim)
  expect_null(objs[[names[[2L]]]]$dim)
  expect_identical(objs[[names[[2L]]]]$str, "<environment>")
  if (requireNamespace("arrow", quietly = TRUE)) {
    expect_equal(objs[[names[[3L]]]]$dim, c(3, 2))
    expect_identical(objs[[names[[3L]]]]$str, "Table: 3 x 2")
    expect_equal(objs[[names[[4L]]]]$dim, c(10, 1))
    expect_identical(objs[[names[[4L]]]]$str, "FileSystemDataset: 10 x 1")
  }
})
