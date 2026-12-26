# The extension starts this worker with the R executable and library order
# reported by the actual session. The session writes its environment to a
# private file, one `key=value` line per item with URL-encoded values, so that
# repository URLs stay off the command line. Keep the plan shown in the
# notification for the install call so that approval applies to exactly that
# version and source. The worker avoids jsonlite, which vscode-R is phasing out.
args <- commandArgs(trailingOnly = TRUE)
environment_file <- args[[1L]]
action <- args[[2L]]
minimum_version <- args[[3L]]
tool_root <- args[[4L]]
library_helper <- args[[5L]]
plan_file <- args[[6L]]

read_values <- function(file) {
  lines <- readLines(file, encoding = "UTF-8", warn = FALSE)
  if (!all(grepl("^[A-Za-z]+=", lines))) {
    stop("Malformed R startup environment", call. = FALSE)
  }
  keys <- sub("=.*$", "", lines)
  values <- vapply(
    sub("^[^=]*=", "", lines),
    function(value) {
      decoded <- utils::URLdecode(value)
      Encoding(decoded) <- "UTF-8"
      decoded
    },
    character(1L),
    USE.NAMES = FALSE
  )
  split(values, factor(keys, levels = unique(keys)))
}

encode <- function(value) {
  vapply(
    enc2utf8(as.character(value)),
    utils::URLencode,
    character(1L),
    reserved = TRUE,
    repeated = TRUE,
    USE.NAMES = FALSE
  )
}

environment <- read_values(environment_file)
for (key in c("libraries", "packageType")) {
  if (is.null(environment[[key]])) {
    stop("R startup environment is missing ", key, call. = FALSE)
  }
}
.libPaths(environment$libraries)
# Use the session's repositories as they are: tool_library_plan() declines
# to offer an installation, and says how to configure one, when none is usable.
options(repos = environment$repos, pkgType = environment$packageType[[1L]], timeout = 30)
# Package Manager serves Linux binaries only to a user agent that identifies R and the platform.
# A session can unset it with NULL, which has its own key because an absent userAgent keeps the
# default. `$` would match userAgentNull partially.
if (!is.null(environment[["userAgentNull"]])) {
  options(HTTPUserAgent = NULL)
} else if (!is.null(environment[["userAgent"]])) {
  options(HTTPUserAgent = environment[["userAgent"]][[1L]])
}
tool <- new.env()
sys.source(library_helper, envir = tool)
if (identical(action, "plan")) {
  plan <- tool$tool_library_plan("jdv", minimum_version, tool_root)
  if (!is.null(plan)) {
    saveRDS(plan, plan_file)
    fields <- list(
      version = plan$version,
      repository = plan$repository,
      packageType = plan$package_type,
      sourceBuild = if (isTRUE(plan$source_build)) "TRUE" else "FALSE"
    )
    writeLines(paste0(names(fields), "=", vapply(fields, encode, character(1L))))
  }
} else {
  tool$tool_library_install(
    "jdv",
    minimum_version,
    tool_root,
    timeout_seconds = 30,
    plan = readRDS(plan_file)
  )
}
