# The extension starts this worker with the R executable and library order
# reported by the actual session. Keep the plan shown in the notification for
# the install call so that approval applies to exactly that version and source.
args <- commandArgs(trailingOnly = TRUE)
support_library <- args[[3L]]
if (nzchar(support_library) && !requireNamespace("jsonlite", quietly = TRUE)) {
  loadNamespace("jsonlite", lib.loc = support_library)
}
context <- jsonlite::fromJSON(args[[1L]])
.libPaths(context$libraries)
repos <- context$repos
if (!any(!is.na(repos) & nzchar(repos) & repos != "@CRAN@")) {
  repos <- "https://cloud.r-project.org"
}
options(repos = repos, pkgType = context$packageType, timeout = 30)
tool <- new.env()
sys.source(context$libraryHelper, envir = tool)
if (identical(args[[2L]], "plan")) {
  plan <- tool$tool_library_plan("jdv", context$minimumVersion, context$toolRoot)
  if (is.null(plan)) {
    cat("null")
  } else {
    saveRDS(plan, context$planFile)
    cat(jsonlite::toJSON(
      list(
        version = plan$version,
        repository = plan$repository,
        packageType = plan$package_type,
        sourceBuild = plan$source_build
      ),
      auto_unbox = TRUE
    ))
  }
} else {
  tool$tool_library_install(
    "jdv",
    context$minimumVersion,
    context$toolRoot,
    timeout_seconds = 30,
    plan = readRDS(context$planFile)
  )
}
