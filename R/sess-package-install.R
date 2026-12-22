# Shared by ordinary sess installation and the private Interactive runtime.
sess_install_command <- function(package, library) {
  status <- system2(
    file.path(R.home("bin"), "R"),
    c("CMD", "INSTALL", "--clean", shQuote(paste0("--library=", library)), shQuote(package))
  )
  identical(as.integer(status), 0L)
}

# Use every repository the user configured, in order, as install.packages() would.
# "@CRAN@" cannot be used without asking for a mirror. It is replaced only as
# the CRAN entry, or as the first entry when none is named CRAN. Elsewhere it is
# dropped, so that a configured CRAN mirror does not gain another repository.
sess_resolve_repositories <- function(repos) {
  cloud <- "https://cloud.r-project.org"
  if (is.list(repos)) {
    # Keep the positions of unset entries until the primary one is identified.
    repos <- vapply(
      repos,
      function(repo) {
        if (!length(repo) || (length(repo) == 1L && is.na(repo))) NA_character_ else repo
      },
      ""
    )
  }
  primary <- match("CRAN", names(repos), nomatch = 1L)
  if (length(repos) && repos[[primary]] %in% "@CRAN@") {
    repos[[primary]] <- cloud
  }
  repos <- repos[!is.na(repos) & nzchar(repos) & repos != "@CRAN@"]
  if (length(repos)) repos else c(CRAN = cloud)
}

sess_install_dependencies <- function(packages, library, repos) {
  utils::install.packages(packages, lib = library, repos = repos)
}

sess_verify_package <- function(library, required, expected_revision, interactive) {
  # Verification must not accidentally use an older namespace already loaded
  # in the terminal from which Attach was invoked.
  code <- paste(
    "a <- commandArgs(TRUE); ns <- loadNamespace('sess', lib.loc=a[1]);",
    "stopifnot(normalizePath(getNamespaceInfo(ns,'path')) == normalizePath(file.path(a[1],'sess')));",
    "stopifnot(utils::compareVersion(as.character(utils::packageVersion('sess',lib.loc=a[1])),a[2]) >= 0);",
    "stopifnot(identical(",
    "utils::packageDescription('sess',lib.loc=a[1],fields='Config/vscode-R/source-revision'),",
    "a[3]));",
    "stopifnot(all(c('connect','notify_client','request_client') %in% getNamespaceExports(ns)));",
    "if (a[4] == 'TRUE') {",
    "stopifnot(all(c('interactive_stop','display') %in% getNamespaceExports(ns)));",
    "stopifnot(all(vapply(c('interactive_start','interactive_execute'),",
    "function(n) exists(n, ns, mode='function', inherits=FALSE), FALSE)));",
    "stopifnot(utils::packageDescription('sess',lib.loc=a[1],fields='Config/vscode-R/Interactive') == '1');",
    "stopifnot(utils::packageDescription('sess',lib.loc=a[1],fields='NeedsCompilation') == 'no'); }"
  )
  status <- system2(
    file.path(R.home("bin"), "R"),
    c(
      "--vanilla",
      "--slave",
      "-e",
      shQuote(code),
      "--args",
      shQuote(library),
      shQuote(required),
      shQuote(expected_revision),
      as.character(interactive)
    )
  )
  if (!identical(as.integer(status), 0L)) {
    stop("The installed sess package failed its compatibility/load check.")
  }
}

# repos is NULL unless the caller was given an explicit repository.
sess_install <- function(pkg_path, library, repos = NULL, interactive = FALSE) {
  description <- read.dcf(file.path(pkg_path, "DESCRIPTION"))
  required <- description[1L, "Version"]
  expected_revision <- description[1L, "Config/vscode-R/source-revision"]

  # Pass the caller's library search path to installation/verification children,
  # including project libraries, without sourcing the caller's startup profile.
  keys <- c("R_LIBS", "R_PROFILE_USER", "R_ENVIRON_USER")
  previous <- Sys.getenv(keys, unset = NA_character_, names = TRUE)
  on.exit(
    {
      Sys.unsetenv(keys[is.na(previous)])
      if (!all(is.na(previous))) do.call(Sys.setenv, as.list(previous[!is.na(previous)]))
    },
    add = TRUE
  )
  Sys.setenv(
    R_LIBS = paste(unique(c(library, .libPaths())), collapse = .Platform$path.sep),
    R_PROFILE_USER = "",
    R_ENVIRON_USER = ""
  )

  deps <- if ("Imports" %in% colnames(description)) description[1L, "Imports"] else ""
  deps <- trimws(gsub("\\s*\\(.*\\)", "", unlist(strsplit(deps, ","))))
  # The private Interactive runtime loads rstudioapi itself. Ordinary terminals
  # obtain it on demand from the extension's tool library instead.
  if (interactive) {
    deps <- c(deps, "rstudioapi")
  }
  installed <- utils::installed.packages(lib.loc = unique(c(library, .libPaths())))
  missing <- setdiff(deps[nzchar(deps)], rownames(installed))
  if (length(missing)) {
    # Read the option only now: in a startup profile it can be unset until utils
    # is loaded, which installed.packages() above has done.
    if (is.null(repos)) {
      repos <- getOption("repos")
    }
    sess_install_dependencies(missing, library, sess_resolve_repositories(repos))
  }
  message("Installing bundled sess from: ", pkg_path)
  if (!sess_install_command(pkg_path, library)) {
    stop("Could not install bundled sess.")
  }
  sess_verify_package(library, required, expected_revision, interactive)
  invisible(TRUE)
}
