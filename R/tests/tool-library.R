# Base-R coverage for the managed tool library. All packages are local fixtures.
source("R/tool-library.R")
source("R/tool-consent.R")

local({
  root <- tempfile("tool-library-")
  dir.create(root)
  root <- normalizePath(root, winslash = "/", mustWork = TRUE)
  on.exit(unlink(root, recursive = TRUE), add = TRUE)
  original_paths <- .libPaths()
  on.exit(.libPaths(original_paths), add = TRUE)

  write_package <- function(package, version, imports = NULL) {
    directory <- file.path(root, "source", package)
    dir.create(file.path(directory, "R"), recursive = TRUE, showWarnings = FALSE)
    fields <- c(
      paste0("Package: ", package),
      paste0("Version: ", version),
      paste0("Title: ", package, " fixture"),
      paste0("Description: Local test package for ", package, "."),
      "License: MIT",
      "Author: Test Author",
      "Maintainer: Test Author <test@example.com>",
      "Encoding: UTF-8"
    )
    if (!is.null(imports)) {
      fields <- c(fields, paste0("Imports: ", imports))
    }
    writeLines(fields, file.path(directory, "DESCRIPTION"))
    writeLines("fixture_value <- function() 'managed'", file.path(directory, "R", "api.R"))
    writeLines("export(fixture_value)", file.path(directory, "NAMESPACE"))
    archive <- file.path(root, "repo", "src", "contrib")
    dir.create(archive, recursive = TRUE, showWarnings = FALSE)
    unlink(list.files(
      archive,
      pattern = paste0("^", package, "_.*\\.tar\\.gz$"),
      full.names = TRUE
    ))
    previous <- setwd(dirname(directory))
    on.exit(setwd(previous), add = TRUE)
    result <- system2(
      file.path(R.home("bin"), "R"),
      c("CMD", "build", "--no-build-vignettes", shQuote(basename(directory))),
      stdout = TRUE,
      stderr = TRUE
    )
    status <- attr(result, "status")
    if (!is.null(status) && status != 0L) {
      stop(paste(result, collapse = "\n"))
    }
    built <- list.files(".", pattern = "\\.tar\\.gz$", full.names = TRUE)
    stopifnot(length(built) == 1L)
    stopifnot(file.copy(built, archive))
    unlink(built)
    setwd(previous)
    invisible(directory)
  }

  # Build a package with an external dependency and verify that it is rejected.
  write_package("jgddep", "1.0.0")
  write_package("jgd", "1.3.0", imports = "jgddep")
  tools::write_PACKAGES(file.path(root, "repo", "src", "contrib"), type = "source")
  repo <- paste0("file:///", sub("^/", "", normalizePath(file.path(root, "repo"), winslash = "/")))
  previous_pkg_type <- getOption("pkgType")
  options(pkgType = "source")
  on.exit(options(pkgType = previous_pkg_type), add = TRUE)
  root_path <- file.path(root, "vscode-R")
  managed <- tool_library_path(root_path)
  stopifnot(identical(
    managed,
    file.path(
      root_path,
      "packages",
      R.version$platform,
      paste(R.version$major, strsplit(R.version$minor, ".", fixed = TRUE)[[1L]][1L], sep = "."),
      "library"
    )
  ))

  # DESCRIPTION can look compatible even when the installed package cannot load.
  broken_root <- file.path(root, "broken")
  broken_library <- tool_library_path(broken_root)
  broken_package <- file.path(broken_library, "jgd")
  dir.create(broken_package, recursive = TRUE)
  writeLines(c("Package: jgd", "Version: 1.0.0"), file.path(broken_package, "DESCRIPTION"))
  original_failure <- tryCatch(loadNamespace("jgd", lib.loc = broken_library), error = identity)
  failure <- tryCatch(tool_library_load("jgd", "1.0.0", broken_root), error = identity)
  stopifnot(
    inherits(original_failure, "error"),
    inherits(failure, "error"),
    grepl(broken_package, conditionMessage(failure), fixed = TRUE),
    grepl("Remove ", conditionMessage(failure), fixed = TRUE),
    grepl("installation on the next startup", conditionMessage(failure), fixed = TRUE),
    grepl(conditionMessage(original_failure), conditionMessage(failure), fixed = TRUE),
    file.exists(file.path(broken_package, "DESCRIPTION"))
  )
  .libPaths(c(broken_library, original_paths))
  user_failure <- tryCatch(tool_library_load("jgd", "1.0.0", broken_root), error = identity)
  stopifnot(identical(conditionMessage(user_failure), conditionMessage(original_failure)))
  .libPaths(original_paths)

  project_library <- file.path(root, "project library")
  package_manager_library <- file.path(root, "package manager library")
  user_library <- file.path(root, "user library")
  dir.create(project_library)
  dir.create(package_manager_library)
  dir.create(user_library)
  .libPaths(c(project_library, package_manager_library, user_library, original_paths))
  before <- .libPaths()
  snapshot <- function(path) {
    files <- sort(list.files(path, recursive = TRUE, all.files = TRUE, no.. = TRUE))
    list(files = files, contents = unname(tools::md5sum(file.path(path, files))))
  }
  ordinary_libraries <- c(project_library, package_manager_library, user_library)
  for (library in ordinary_libraries) {
    writeLines("Keep this file.", file.path(library, "sentinel"))
  }
  ordinary_before <- lapply(ordinary_libraries, snapshot)
  stopifnot(tool_library_check("jgd", "1.0.0", root_path)$install_required)
  stopifnot(inherits(
    tryCatch(tool_library_check("arbitrary", "1.0.0", root_path), error = identity),
    "error"
  ))
  stopifnot(identical(unname(.vscode_r_tool_packages), c("jdv", "jgd", "rstudioapi")))
  stopifnot(isTRUE(.tool_validate_request("rstudioapi", "0.4.0")))
  for (invalid in c("", "1.foo", "https://example.com/pkg")) {
    stopifnot(inherits(
      tryCatch(tool_library_check("jgd", invalid, root_path), error = identity),
      "error"
    ))
  }
  for (field in c("Depends", "LinkingTo")) {
    description <- matrix("jgddep", nrow = 1L, dimnames = list(NULL, field))
    stopifnot(!.tool_dependencies_allowed(description))
  }
  stopifnot(.tool_dependencies_allowed(matrix(
    "R (>= 4.0), stats",
    nrow = 1L,
    dimnames = list(NULL, "Depends")
  )))
  rejection <- tryCatch(
    tool_library_install("jgd", "1.3.0", root_path, repos = c(CRAN = repo)),
    error = identity
  )
  stopifnot(
    inherits(rejection, "error"),
    grepl("non-base package dependencies", conditionMessage(rejection), fixed = TRUE)
  )
  stopifnot(!dir.exists(file.path(managed, "jgd")))

  # Replace it with a dependency-free package, then install without network access.
  write_package("jgd", "1.2.0")
  tools::write_PACKAGES(file.path(root, "repo", "src", "contrib"), type = "source")
  # The same verification failure must distinguish first installation from an update.
  failing_install <- tool_library_install
  environment(failing_install) <- list2env(
    list(.tool_verify_child = function(...) stop("fixture verification failure")),
    parent = environment(tool_library_install)
  )
  for (updating in c(FALSE, TRUE)) {
    failure_root <- file.path(root, if (updating) "failed update" else "failed installation")
    if (updating) {
      existing <- file.path(tool_library_path(failure_root), "jgd")
      dir.create(existing, recursive = TRUE)
      writeLines(c("Package: jgd", "Version: 0.1.0"), file.path(existing, "DESCRIPTION"))
    }
    failure <- tryCatch(
      failing_install("jgd", "1.0.0", failure_root, repos = c(CRAN = repo)),
      error = identity
    )
    expected <- paste0(
      "Could not ",
      if (updating) "update" else "install",
      " the managed jgd package. ",
      if (updating) "Close other R sessions using it and try again. " else "",
      "fixture verification failure"
    )
    stopifnot(inherits(failure, "error"), identical(conditionMessage(failure), expected))
  }
  too_old <- tryCatch(
    tool_library_install("jgd", "1.3.0", root_path, repos = c(CRAN = repo)),
    error = identity
  )
  stopifnot(inherits(too_old, "error"), !dir.exists(file.path(managed, "jgd")))
  mirror_error <- tryCatch(
    tool_library_plan("jgd", "1.0.0", root_path, repos = c(CRAN = "@CRAN@")),
    error = identity
  )
  stopifnot(
    inherits(mirror_error, "error"),
    grepl("@CRAN@", conditionMessage(mirror_error), fixed = TRUE),
    grepl("https://cloud.r-project.org", conditionMessage(mirror_error), fixed = TRUE),
    grepl(".Rprofile", conditionMessage(mirror_error), fixed = TRUE)
  )
  frozen_plan <- tool_library_plan("jgd", "1.0.0", root_path, repos = c(CRAN = repo))
  stopifnot(identical(frozen_plan$version, "1.2.0"))
  consent_lines <- .tool_consent_lines(frozen_plan, strrep("a", 32L), "once")
  stopifnot(identical(
    consent_lines[1:5],
    c(
      "vscode-r-package-consent-v1",
      strrep("a", 32L),
      paste(
        R.version$platform,
        paste(R.version$major, strsplit(R.version$minor, ".", fixed = TRUE)[[1L]][1L], sep = "."),
        sep = "|"
      ),
      "once",
      "1"
    )
  ))
  stopifnot(identical(
    consent_lines[6:11],
    c(
      "jgd",
      "1.0.0",
      "1.2.0",
      frozen_plan$repository,
      frozen_plan$package_type,
      if (frozen_plan$source_build) "yes" else "no"
    )
  ))
  frozen_install <- tool_library_install(
    "jgd",
    "1.0.0",
    root_path,
    repos = character(),
    plan = frozen_plan
  )
  stopifnot(identical(frozen_install$version, "1.2.0"))
  stopifnot(inherits(
    tryCatch(.tool_validate_install_plan(frozen_plan, "jgd", "2.0.0", root_path), error = identity),
    "error"
  ))
  result <- tool_library_install("jgd", "1.0.0", root_path, repos = c(CRAN = repo))
  stopifnot(identical(result$source, "managed"), identical(result$version, "1.2.0"))
  stopifnot(identical(.libPaths(), before))
  stopifnot(identical(tool_library_check("jgd", "1.0.0", root_path)$source, "managed"))
  stopifnot(identical(lapply(ordinary_libraries, snapshot), ordinary_before))
  no_update <- tool_library_install("jgd", "1.0.0", root_path, repos = character())
  stopifnot(identical(no_update$version, "1.2.0"))
  write_package("jgd", "1.4.0")
  tools::write_PACKAGES(file.path(root, "repo", "src", "contrib"), type = "source")
  upgrade <- tool_library_install("jgd", "1.3.0", root_path, repos = c(CRAN = repo))
  stopifnot(identical(upgrade$version, "1.4.0"))
  stopifnot(
    identical(lapply(ordinary_libraries, snapshot), ordinary_before),
    identical(.libPaths(), before)
  )

  lock_path <- file.path(dirname(managed), ".setup-lock")
  stopifnot(isTRUE(.tool_with_library_lock(managed, dir.exists(lock_path))))
  stopifnot(!dir.exists(lock_path))
  owner_error <- tryCatch(
    .tool_with_library_lock(managed, stop("fixture failure")),
    error = identity
  )
  stopifnot(inherits(owner_error, "error"), !dir.exists(lock_path))
  dir.create(lock_path)
  lock_timeout <- tryCatch(
    .tool_with_library_lock(managed, TRUE, timeout_seconds = 0),
    error = identity
  )
  stopifnot(inherits(lock_timeout, "error"), dir.exists(lock_path))
  unlink(lock_path, recursive = TRUE)

  # A compatible ordinary library copy wins over the managed one.
  utils::install.packages(
    file.path(root, "source", "jgd"),
    repos = NULL,
    type = "source",
    lib = user_library,
    quiet = TRUE
  )
  .libPaths(c(user_library, .Library))
  user_paths <- .libPaths()
  user_choice <- tool_library_check("jgd", "1.0.0", root_path)
  stopifnot(identical(user_choice$source, "user"))
  user_namespace <- tool_library_load("jgd", "1.0.0", root_path)
  stopifnot(identical(
    normalizePath(getNamespaceInfo(user_namespace, "path"), winslash = "/"),
    normalizePath(file.path(user_library, "jgd"), winslash = "/")
  ))
  stopifnot(identical(.libPaths(), user_paths))
  unloadNamespace("jgd")
  .libPaths(setdiff(before, user_library))
  managed_paths <- .libPaths()
  namespace <- tool_library_load("jgd", "1.0.0", root_path)
  stopifnot(identical(getExportedValue("jgd", "fixture_value")(), "managed"))
  stopifnot(identical(
    normalizePath(getNamespaceInfo(namespace, "path"), winslash = "/"),
    normalizePath(file.path(managed, "jgd"), winslash = "/")
  ))
  stopifnot(is.null(tool_library_load("jgd", "2.0.0", root_path)))
  child_rejection <- tryCatch(.tool_verify_child("jgd", "2.0.0", managed), error = identity)
  stopifnot(inherits(child_rejection, "error"))
  stopifnot(identical(.libPaths(), managed_paths))

  # Exercise the Interactive worker's two subprocesses with a frozen local plan.
  write_package("jdv", "999.0.0")
  tools::write_PACKAGES(file.path(root, "repo", "src", "contrib"), type = "source")
  # Values are URL-encoded so that a literal "%2F" in a path survives the round trip.
  environment_file <- file.path(root, "startup-environment")
  encode <- function(value) {
    vapply(value, utils::URLencode, "", reserved = TRUE, repeated = TRUE, USE.NAMES = FALSE)
  }
  writeLines(
    c(
      paste0("libraries=", encode(managed_paths)),
      paste0("repos=", encode(repo)),
      "packageType=source"
    ),
    environment_file
  )
  run_worker <- function(
    action,
    environment = environment_file,
    helper = normalizePath("R/tool-library.R", winslash = "/")
  ) {
    output <- suppressWarnings(system2(
      file.path(R.home("bin"), "Rscript"),
      c(
        "--vanilla",
        shQuote("R/install-startup-jdv.R"),
        shQuote(environment),
        action,
        "999.0.0",
        shQuote(root_path),
        shQuote(helper),
        shQuote(file.path(root, "startup-plan.rds"))
      ),
      stdout = TRUE,
      stderr = TRUE
    ))
    status <- attr(output, "status")
    attr(output, "status") <- NULL
    list(status = if (is.null(status)) 0L else status, output = output)
  }
  # Both steps download with the user agent of the session.
  agent_file <- file.path(root, "startup-environment-agent")
  writeLines(
    c(readLines(environment_file), paste0("userAgent=", encode("R/9.9.9 (session agent)"))),
    agent_file
  )
  agent_helper <- file.path(root, "report-agent.R")
  writeLines(
    c(
      "report <- function(...) {",
      "  agent <- getOption('HTTPUserAgent')",
      "  message(if (is.null(agent)) 'agent is NULL' else paste('agent:', agent))",
      "  NULL",
      "}",
      "tool_library_plan <- report",
      "tool_library_install <- report"
    ),
    agent_helper
  )
  for (action in c("plan", "install")) {
    reported <- run_worker(action, agent_file, agent_helper)
    stopifnot(identical(reported$status, 0L))
    stopifnot("agent: R/9.9.9 (session agent)" %in% reported$output)
  }
  # A session can also unset the user agent, unlike a file that does not mention it.
  writeLines(c(readLines(environment_file), "userAgentNull=TRUE"), agent_file)
  for (action in c("plan", "install")) {
    reported <- run_worker(action, agent_file, agent_helper)
    stopifnot(identical(reported$status, 0L))
    stopifnot("agent is NULL" %in% reported$output)
  }
  # Without a usable repository the worker declines like the terminal does,
  # rather than substituting one the session did not configure.
  unconfigured_file <- file.path(root, "startup-environment-unconfigured")
  writeLines(
    c(paste0("libraries=", encode(managed_paths)), "repos=%40CRAN%40", "packageType=source"),
    unconfigured_file
  )
  unconfigured <- run_worker("plan", unconfigured_file)
  stopifnot(unconfigured$status != 0L, any(grepl("placeholder", unconfigured$output, fixed = TRUE)))
  # A site library that the session excluded must not satisfy the plan. The
  # extension points R_LIBS_SITE at a missing directory to leave it out.
  site_library <- file.path(root, "site-library")
  dir.create(site_library)
  utils::install.packages("jdv", lib = site_library, repos = repo, type = "source", quiet = TRUE)
  with_site_library <- function(value, code) {
    previous <- Sys.getenv("R_LIBS_SITE", unset = NA_character_)
    Sys.setenv(R_LIBS_SITE = value)
    on.exit(
      if (is.na(previous)) Sys.unsetenv("R_LIBS_SITE") else Sys.setenv(R_LIBS_SITE = previous)
    )
    code
  }
  with_site <- with_site_library(site_library, run_worker("plan"))
  stopifnot(identical(with_site$status, 0L), !any(grepl("^version=", with_site$output)))
  planned <- with_site_library(file.path(root, "no-site-library"), run_worker("plan"))
  stopifnot(identical(planned$status, 0L))
  planned <- planned$output
  version <- utils::URLdecode(sub("^version=", "", grep("^version=", planned, value = TRUE)))
  stopifnot(identical(version, "999.0.0"), !dir.exists(file.path(managed, "jdv")))
  stopifnot(identical(run_worker("install")$status, 0L))
  stopifnot(identical(as.character(utils::packageVersion("jdv", lib.loc = managed)), version))

  cat("managed tool library tests passed\n")
})
