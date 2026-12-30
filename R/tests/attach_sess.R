# Base-R integration coverage for manual attach consent; all packages are local fixtures.
source("R/sess_source.R")
root <- tempfile("attach-sess-")
dir.create(root)
on.exit(unlink(root, recursive = TRUE), add = TRUE)
Sys.unsetenv("VSCODE_R_SESS_STARTUP_FILE")

revision <- paste0("git-tree:", strrep("a", 40))
mismatch <- paste0("git-tree:", strrep("b", 40))
pkg <- file.path(root, "bundled", "sess")
dir.create(file.path(pkg, "R"), recursive = TRUE)
writeLines(
  c(
    "Package: sess",
    "Version: 1.0.0",
    "Title: Manual Attach Consent Fixture",
    "Description: A local fixture for manual attach consent.",
    "License: MIT",
    "Author: Test Author",
    "Maintainer: Test Author <test@example.com>",
    paste0("Config/vscode-R/source-revision: ", revision)
  ),
  file.path(pkg, "DESCRIPTION")
)
writeLines(
  c(
    "connect <- function(endpoint=NULL, plot_backend=NULL, use_rstudioapi=TRUE, ...) {",
    "  options(vscodeR.test.use_rstudioapi=use_rstudioapi,",
    "          vscodeR.test.connect.args=list(...)); TRUE",
    "}",
    "notify_client <- function(...) NULL",
    "request_client <- function(...) NULL",
    ".onLoad <- function(libname, pkgname) {",
    "  complete <- Sys.getenv('VSCODE_R_TEST_INSTALL_COMPLETE', '')",
    "  if (nzchar(complete) && !file.exists(complete)) stop('loaded before install completed')",
    "  role <- Sys.getenv('VSCODE_R_TEST_ROLE', '')",
    "  owner_file <- Sys.getenv('VSCODE_R_TEST_LOCK_OWNER', '')",
    "  if (role == 'follower' && nzchar(owner_file) &&",
    "      identical(readLines(owner_file, warn=FALSE)[[1L]], 'owner')) {",
    "    stop('follower loaded while owner held setup lock')",
    "  }",
    "  log <- Sys.getenv('VSCODE_R_TEST_LOAD_LOG', '')",
    "  if (nzchar(log)) cat(role, '\\n', sep='', file=log, append=TRUE)",
    "}"
  ),
  file.path(pkg, "R", "api.R")
)
writeLines(
  c("export(connect)", "export(notify_client)", "export(request_client)"),
  file.path(pkg, "NAMESPACE")
)

runner <- file.path(root, "run-case.R")
# Match production: the follower waits through the owner's consent, install and load.
# Source installation can take more than a minute on Windows runners.
parallel_setup_timeout <- 300
writeLines(
  c(
    "args <- commandArgs(TRUE)",
    "mode <- args[[1L]]; root <- args[[2L]]; pkg <- args[[3L]]",
    "revision <- args[[4L]]; mismatch <- args[[5L]]",
    "role <- if (length(args) >= 6L) args[[6L]] else ''",
    "result_file <- if (length(args) >= 7L) args[[7L]] else ''",
    "source(file.path(getwd(), 'R', 'sess_source.R'))",
    "source(file.path(getwd(), 'R', 'terminal-startup.R'))",
    "normal <- file.path(root, 'normal library')",
    "dir.create(normal, recursive=TRUE, showWarnings=FALSE)",
    "consent <- file.path(root, 'consent')",
    "dir.create(consent, recursive=TRUE, showWarnings=FALSE)",
    "managed_root <- file.path(root, 'vscode-R')",
    "managed_library <- sess_managed_library(managed_root, revision)",
    "ready_path <- file.path(dirname(managed_library), '.ready')",
    "startup_status <- file.path(root, 'profile.status')",
    "lock_path <- file.path(dirname(managed_library), '.setup-lock')",
    # An open marker inside the lock can prevent directory removal on Windows.
    "owner_file <- file.path(root, 'fixture-owner')",
    "owner_ready <- file.path(root, 'owner-lock-ready')",
    "follower_observed <- file.path(root, 'follower-observed-lock')",
    "load_log <- file.path(root, 'load-log')",
    "install_complete <- file.path(root, 'install-complete')",
    "install_helper <- Sys.getenv('VSCODE_R_TEST_INSTALL_HELPER', '')",
    "if (startsWith(mode, 'parallel_')) {",
    "  Sys.setenv(VSCODE_R_TEST_ROLE=role, VSCODE_R_TEST_LOCK_OWNER=owner_file,",
    "             VSCODE_R_TEST_LOAD_LOG=load_log,",
    "             VSCODE_R_TEST_INSTALL_COMPLETE=install_complete)",
    "  dir.create <- function(path, ...) {",
    "    created <- base::dir.create(path, ...)",
    "    if (!identical(path, lock_path)) return(created)",
    "    if (created) {",
    "      writeLines(role, owner_file)",
    "      if (role == 'owner') file.create(owner_ready)",
    "    } else if (role == 'follower' && !file.exists(follower_observed)) {",
    "      file.create(follower_observed)",
    "    }",
    "    created",
    "  }",
    "  file.rename <- function(from, to) {",
    "    renamed <- base::file.rename(from, to)",
    "    if (isTRUE(renamed) && grepl('\\\\.request$', to)) {",
    "      cat(to, '\\n', file=Sys.getenv('VSCODE_R_TEST_REQUEST_LOG'), append=TRUE)",
    "    }",
    "    renamed",
    "  }",
    "}",
    "source(file.path(getwd(), 'R', 'attach_sess.R'))",
    "project_library <- file.path(root, 'project library')",
    "Sys.setenv(R_LIBS_USER=file.path(root, 'empty user library'), R_LIBS_SITE=.Library)",
    "profile_mode <- startsWith(mode, 'profile_')",
    "if (!profile_mode) .libPaths(c(normal, .Library))",
    "ordinary <- .libPaths()",
    "same_paths <- function(x, y) identical(normalizePath(x, winslash='/'),",
    "                                     normalizePath(y, winslash='/'))",
    "startup_token <- Sys.getenv('VSCODE_R_SESS_STARTUP_TOKEN', '')",
    "read_startup <- function(expected_state, expected_endpoint='endpoint') {",
    "  lines <- readLines(startup_status, warn=FALSE)",
    "  stopifnot(length(lines) == 6L, lines[[1L]] == 'vscode-r-terminal-startup-v1')",
    "  stopifnot(identical(lines[[2L]], startup_token))",
    "  stopifnot(grepl('^[A-Za-z0-9_-]{16,64}$', lines[[3L]]))",
    "  stopifnot(grepl('^[1-9][0-9]*$', lines[[4L]]),",
    "            identical(lines[[4L]], as.character(Sys.getpid())))",
    "  stopifnot(identical(lines[[5L]], expected_endpoint),",
    "            identical(lines[[6L]], expected_state))",
    "  lines",
    "}",
    "check_user_profile <- function() {",
    "  baseline <- readRDS(file.path(root, 'profile-libraries.rds'))",
    "  if (!same_paths(.libPaths(), baseline)) stop('user profile library paths changed')",
    "  stopifnot(file.exists(file.path(root, 'user-profile-ran'))) ",
    "  stopifnot(any(normalizePath(.libPaths()) == normalizePath(project_library)))",
    "}",
    "attach_sess <- function(endpoint='endpoint', timeout=180, setup_timeout=8, use_rstudioapi=TRUE,",
    "                        attachment_id=NULL, auto_activate=TRUE) {",
    "  vscode_r_attach_sess(endpoint, pkg, managed_root, consent,",
    "    file.path(getwd(), 'R', 'sess_source.R'),",
    "    if (nzchar(install_helper)) install_helper else",
    "      file.path(getwd(), 'R', 'sess-package-install.R'),",
    "    'standard', timeout_seconds=timeout, setup_timeout_seconds=setup_timeout,",
    "    use_rstudioapi=use_rstudioapi, attachment_id=attachment_id,",
    "    auto_activate=auto_activate)",
    "}",
    "check_connection_metadata <- function() {",
    "  connection_test <- new.env(parent=globalenv())",
    "  connection_test$.sess_env <- new.env(parent=emptyenv())",
    "  connection_test$.session_id <- function() 'fixture-session'",
    "  connection_test$`%||%` <- function(x, y) if (is.null(x)) y else x",
    "  connection_test$.resolve_plot_backend <- function(x) 'standard'",
    "  connection_test$.jdv_load_available <- function() invisible(FALSE)",
    "  connection_test$.jdv_supported <- function() FALSE",
    "  connection_test$.resolve_endpoint <- function(endpoint=NULL, ...) {",
    "    if (is.null(endpoint)) '' else endpoint",
    "  }",
    "  connection_test$disconnect_count <- 0L",
    "  sys.source(file.path(getwd(), 'sess', 'R', 'server.R'), connection_test)",
    "  connection_test$.transport_disconnect <- function(...) {",
    "    connection_test$disconnect_count <- connection_test$disconnect_count + 1L",
    "    connection_test$.sess_env$reconnect <- NULL",
    "    connection_test$.sess_env$con <- NULL",
    "  }",
    "  invalid <- list(list(attachment_id=1), list(attachment_id=NA_character_),",
    "                  list(attachment_id='bad/id'), list(auto_activate=NA),",
    "                  list(auto_activate=FALSE))",
    "  for (args in invalid) {",
    "    rejected <- tryCatch({ do.call(connection_test$connect, c(list(endpoint=''), args)); FALSE },",
    "                         error=function(e) TRUE)",
    "    stopifnot(rejected, connection_test$disconnect_count == 0L)",
    "  }",
    "  result <- connection_test$connect(endpoint='', attachment_id='console_7',",
    "                                    auto_activate=FALSE)",
    "  stopifnot(identical(result, FALSE),",
    "            identical(connection_test$.sess_env$attachment_id, 'console_7'),",
    "            identical(connection_test$.sess_env$auto_activate, FALSE))",
    "  metadata <- connection_test$.session_attach_metadata()",
    "  stopifnot(identical(metadata$attachment_id, 'console_7'),",
    "            identical(metadata$auto_activate, FALSE))",
    "  result <- connection_test$connect(endpoint='')",
    "  stopifnot(identical(result, FALSE),",
    "            is.null(connection_test$.sess_env$attachment_id),",
    "            identical(connection_test$.sess_env$auto_activate, TRUE))",
    "  metadata <- connection_test$.session_attach_metadata()",
    "  stopifnot(!('attachment_id' %in% names(metadata)),",
    "            !('auto_activate' %in% names(metadata)))",
    "  discovery <- file.path(root, 'fixture-discovery')",
    "  endpoint <- tempfile(fileext='.sock')",
    "  Sys.setenv(SESS_DISCOVERY_FILE=discovery)",
    "  Sys.unsetenv('SESS_ENDPOINT')",
    "  old_startup <- options(vscodeR.terminalStartup=list(",
    "    file=paste0(discovery, '.startup'), pid=Sys.getpid(), endpoint=endpoint,",
    "    run=function(endpoint, setup) setup()))",
    "  connection_test$.read_discovery <- function(path) list(endpoint=endpoint)",
    "  connection_test$.configure_discovery_jgd <- function(discovery, enabled) NULL",
    "  retry <- NULL",
    "  connection_test$.schedule_reconnect <- function(settings) retry <<- settings",
    "  result <- connection_test$connect(attachment_id='console_8', auto_activate=FALSE)",
    "  stopifnot(identical(result, FALSE), identical(retry$options$attachment_id, 'console_8'),",
    "            identical(retry$options$auto_activate, FALSE))",
    "  result <- connection_test$connect()",
    "  stopifnot(identical(result, FALSE), is.null(retry$options$attachment_id),",
    "            identical(retry$options$auto_activate, TRUE),",
    "            is.null(connection_test$.sess_env$attachment_id))",
    "  options(old_startup)",
    "  Sys.unsetenv('SESS_DISCOVERY_FILE')",
    "}",
    "publish_result <- function(value) {",
    "  temporary <- tempfile(tmpdir=dirname(result_file))",
    "  on.exit(unlink(temporary))",
    "  writeLines(value, temporary)",
    "  if (!file.rename(temporary, result_file)) stop('could not publish child result')",
    "}",
    "execute_case <- function() {",
    "if (mode %in% c('exact', 'prepared', 'markers')) {",
    "  expected <- if (mode == 'exact') normal else",
    "    sess_managed_library(managed_root, revision)",
    "  dir.create(expected, recursive=TRUE, showWarnings=FALSE)",
    "  utils::install.packages(pkg, repos=NULL, type='source', lib=expected, quiet=TRUE)",
    "  if (mode == 'prepared') writeLines(revision, ready_path)",
    "  if (mode %in% c('exact', 'prepared')) {",
    "    result <- attach_sess(timeout=0, use_rstudioapi=FALSE,",
    "                          attachment_id='console_1', auto_activate=FALSE)",
    "    stopifnot(identical(result, TRUE), same_paths(.libPaths(), ordinary))",
    "    stopifnot(identical(getOption('vscodeR.test.use_rstudioapi'), FALSE))",
    "    stopifnot(identical(getOption('vscodeR.test.connect.args'),",
    "                        list(attachment_id='console_1', auto_activate=FALSE, allow_jgd=TRUE)))",
    "    stopifnot(identical(sess_loaded_source_revision(), revision))",
    "    actual <- getNamespaceInfo(asNamespace('sess'), 'path')",
    "    stopifnot(same_paths(actual, file.path(expected, 'sess')))",
    "    if (mode == 'prepared') stopifnot(identical(readLines(ready_path), revision))",
    "    stopifnot(length(list.files(consent, pattern='\\\\.request$')) == 0L)",
    "    check_connection_metadata()",
    "    if (mode == 'exact') {",
    "      legacy_result <- vscode_r_attach_sess('endpoint', pkg, managed_root, consent,",
    "        file.path(getwd(), 'R', 'sess_source.R'),",
    "        file.path(getwd(), 'R', 'sess-package-install.R'), 'standard', 0)",
    "      stopifnot(identical(legacy_result, TRUE),",
    "                identical(getOption('vscodeR.test.use_rstudioapi'), TRUE))",
    "      stopifnot(identical(getOption('vscodeR.test.connect.args'), list(allow_jgd=TRUE)))",
    "      blocked_file <- file.path(root, 'missing-directory', 'startup')",
    "      context <- vscode_r_startup_register(blocked_file, strrep('c', 32), 'endpoint')",
    "      called <- FALSE",
    "      result <- vscode_r_startup_run(context, function() { called <<- TRUE; TRUE })",
    "      stopifnot(identical(result, FALSE), !called, !file.exists(blocked_file))",
    "      reconnect_file <- file.path(root, 'reconnect.status')",
    "      reconnect_context <- vscode_r_startup_register(",
    "        reconnect_file, strrep('d', 32), 'endpoint-a')",
    "      result <- vscode_r_startup_run(reconnect_context, function() TRUE)",
    "      first <- readLines(reconnect_file, warn=FALSE)",
    "      stopifnot(identical(result, TRUE), length(first) == 6L,",
    "                first[[5L]] == 'endpoint-a', first[[6L]] == 'ready')",
    "      scheduler <- new.env(parent=globalenv())",
    "      scheduler$.sess_env <- new.env(parent=emptyenv())",
    "      scheduler$.sess_env$transport_generation <- 1L",
    "      scheduler$.sess_env$con <- NULL",
    "      scheduler$.sess_env$reconnect <- NULL",
    "      scheduler$.sess_env$pending_responses <- list()",
    "      scheduler$.sess_env$read_buffer <- ''",
    "      connect_count <- 0L; observed <- list(); observed_options <- list(); callbacks <- list()",
    "      schedule <- function(callback, delay) {",
    "        callbacks[[length(callbacks) + 1L]] <<- callback",
    "      }",
    "      sys.source(file.path(getwd(), 'sess', 'R', 'server.R'), scheduler)",
    "      scheduler$.read_discovery <- function(path) list(endpoint='endpoint-b')",
    "      scheduler$.configure_discovery_jgd <- function(discovery, enabled) NULL",
    "      scheduler$runtime_stop <- function(preserve_plots=FALSE) invisible(NULL)",
    "      scheduler$connect <- function(endpoint, ...) {",
    "        connect_count <<- connect_count + 1L",
    "        observed[[connect_count]] <<- readLines(reconnect_file, warn=FALSE)",
    "        observed_options[[connect_count]] <<- list(...) ",
    "        if (connect_count == 1L) return(FALSE)",
    "        scheduler$.sess_env$con <- list(endpoint=endpoint)",
    "        TRUE",
    "      }",
    "      settings <- list(path=file.path(root, 'discovery'), endpoint='endpoint-a',",
    "                       options=list(plot_backend='standard', attachment_id='console_10',",
    "                                     auto_activate=FALSE))",
    "      scheduler$.schedule_reconnect(settings, 1L, schedule)",
    "      callbacks[[1L]]()",
    "      failed <- readLines(reconnect_file, warn=FALSE)",
    "      stopifnot(length(observed) == 1L, observed[[1L]][[5L]] == 'endpoint-b',",
    "                observed[[1L]][[6L]] == 'pending')",
    "      stopifnot(identical(observed_options[[1L]]$attachment_id, 'console_10'),",
    "                identical(observed_options[[1L]]$auto_activate, FALSE))",
    "      stopifnot(failed[[5L]] == 'endpoint-b', failed[[6L]] == 'failed',",
    "                failed[[3L]] != first[[3L]], length(callbacks) == 2L)",
    "      callbacks[[2L]]()",
    "      ready <- readLines(reconnect_file, warn=FALSE)",
    "      stopifnot(length(observed) == 2L, observed[[2L]][[5L]] == 'endpoint-b',",
    "                observed[[2L]][[6L]] == 'pending')",
    "      stopifnot(identical(observed_options[[2L]]$attachment_id, 'console_10'),",
    "                identical(observed_options[[2L]]$auto_activate, FALSE))",
    "      stopifnot(ready[[5L]] == 'endpoint-b', ready[[6L]] == 'ready',",
    "                ready[[3L]] != failed[[3L]], connect_count == 2L)",
    "    }",
    "  } else if (mode == 'markers') {",
    "    description <- file.path(expected, 'sess', 'DESCRIPTION')",
    "    before <- readLines(description, warn=FALSE)",
    "    result <- attach_sess(timeout=8)",
    "    stopifnot(identical(result, FALSE), !('sess' %in% loadedNamespaces()))",
    "    stopifnot(same_paths(.libPaths(), ordinary), identical(readLines(description), before))",
    "    stopifnot(!file.exists(ready_path))",
    "    writeLines(mismatch, ready_path)",
    "    result <- attach_sess(timeout=8)",
    "    stopifnot(identical(result, FALSE), !('sess' %in% loadedNamespaces()))",
    "    stopifnot(same_paths(.libPaths(), ordinary), identical(readLines(description), before))",
    "    stopifnot(identical(readLines(ready_path), mismatch))",
    "    stopifnot(length(list.files(consent, pattern='\\\\.request$')) == 0L)",
    "  }",
    "} else if (mode == 'mismatch') {",
    "  utils::install.packages(pkg, repos=NULL, type='source', lib=normal, quiet=TRUE)",
    "  desc_path <- file.path(normal, 'sess', 'DESCRIPTION')",
    "  desc <- read.dcf(desc_path)",
    "  desc[1L, 'Config/vscode-R/source-revision'] <- mismatch",
    "  write.dcf(desc, desc_path)",
    "  set.seed(8841); seed <- .Random.seed",
    "  result <- attach_sess(timeout=8)",
    "  stopifnot(identical(result, FALSE), identical(seed, .Random.seed))",
    "  stopifnot(same_paths(.libPaths(), ordinary))",
    "  stopifnot(identical(read.dcf(desc_path), desc))",
    "  stopifnot(!dir.exists(sess_managed_library(managed_root, revision)))",
    "} else if (mode == 'profile_exact') {",
    "  expected <- normal",
    "  stopifnot('sess' %in% loadedNamespaces())",
    "  stopifnot(identical(sess_loaded_source_revision(), revision))",
    "  stopifnot(same_paths(.libPaths(), ordinary))",
    "  actual <- getNamespaceInfo(asNamespace('sess'), 'path')",
    "  stopifnot(same_paths(actual, file.path(expected, 'sess')))",
    "  check_user_profile()",
    "  stopifnot(length(list.files(consent, pattern='\\\\.request$')) == 0L)",
    "  stopifnot(identical(read_startup('ready')[[2L]], Sys.getenv('VSCODE_R_SESS_STARTUP_TOKEN')))",
    "} else if (mode == 'profile_decline') {",
    "  wrong_library <- file.path(managed_root, 'fixture-other-platform',",
    "                             '99.99', strrep('a', 40), 'library')",
    "  stopifnot(!('sess' %in% loadedNamespaces()))",
    "  stopifnot(same_paths(.libPaths(), ordinary))",
    "  check_user_profile()",
    "  stopifnot(!dir.exists(sess_managed_library(managed_root, revision)))",
    "  stopifnot(!file.exists(ready_path))",
    "  first_startup <- read_startup('failed')",
    "  stopifnot(file.exists(file.path(wrong_library, 'sess', 'DESCRIPTION')))",
    "  stopifnot(length(list.files(consent, pattern='\\\\.request$')) == 0L)",
    "  context <- vscode_r_startup_existing('reload-endpoint')",
    "  stopifnot(!is.null(context), identical(context$endpoint, 'reload-endpoint'))",
    "  stopifnot(is.null(vscode_r_startup_existing(''))) ",
    "  saved_existing <- vscode_r_startup_existing",
    "  saved_run <- vscode_r_startup_run",
    "  rm(vscode_r_startup_existing, vscode_r_startup_run, envir=.GlobalEnv)",
    "  Sys.unsetenv('VSCODE_R_SESS_STARTUP_HELPER')",
    "  result <- attach_sess(timeout=0)",
    "  assign('vscode_r_startup_existing', saved_existing, envir=.GlobalEnv)",
    "  assign('vscode_r_startup_run', saved_run, envir=.GlobalEnv)",
    "  stopifnot(identical(result, FALSE), !('sess' %in% loadedNamespaces()))",
    "  stopifnot(identical(read_startup('failed')[[3L]], first_startup[[3L]]))",
    "  stopifnot(!length(list.files(consent, pattern='\\\\.request$'))) ",
    "  Sys.unsetenv(c('VSCODE_R_SESS_STARTUP_FILE', 'VSCODE_R_SESS_STARTUP_TOKEN',",
    "                 'VSCODE_R_SESS_STARTUP_ENDPOINT'))",
    "  result <- attach_sess(endpoint='reload-endpoint', timeout=10)",
    "  second_startup <- read_startup('ready', 'reload-endpoint')",
    "  stopifnot(identical(result, TRUE), first_startup[[3L]] != second_startup[[3L]])",
    "  vscode_r_startup_finish(context, first_startup[[3L]], 'failed')",
    "  stopifnot(identical(read_startup('ready', 'reload-endpoint')[[3L]], second_startup[[3L]]))",
    "  stopifnot(identical(sess_loaded_source_revision(), revision))",
    "  actual <- getNamespaceInfo(asNamespace('sess'), 'path')",
    "  stopifnot(same_paths(actual, file.path(sess_managed_library(managed_root, revision), 'sess')))",
    "  stopifnot(identical(readLines(ready_path), revision))",
    "} else if (mode == 'profile_approve') {",
    "  wrong_library <- file.path(managed_root, 'fixture-other-platform',",
    "                             '99.99', strrep('a', 40), 'library')",
    "  library <- sess_managed_library(managed_root, revision)",
    "  stopifnot('sess' %in% loadedNamespaces())",
    "  stopifnot(identical(sess_loaded_source_revision(), revision))",
    "  stopifnot(same_paths(.libPaths(), ordinary))",
    "  check_user_profile()",
    "  actual <- getNamespaceInfo(asNamespace('sess'), 'path')",
    "  stopifnot(same_paths(actual, file.path(library, 'sess')))",
    "  stopifnot(file.exists(file.path(library, 'sess', 'DESCRIPTION')))",
    "  stopifnot(identical(readLines(ready_path), revision))",
    "  stopifnot(identical(read_startup('ready')[[2L]], Sys.getenv('VSCODE_R_SESS_STARTUP_TOKEN')))",
    "  stopifnot(file.exists(file.path(wrong_library, 'sess', 'DESCRIPTION')))",
    "} else if (mode %in% c('parallel_approve', 'parallel_decline', 'parallel_third',",
    "                       'parallel_failure', 'parallel_retry')) {",
    "  timeout <- 10",
    sprintf("  parallel_setup_timeout <- %d", parallel_setup_timeout),
    "  if (mode == 'parallel_approve') {",
    "    result <- attach_sess(timeout=timeout, setup_timeout=parallel_setup_timeout)",
    "    stopifnot(identical(result, TRUE), 'sess' %in% loadedNamespaces())",
    "    stopifnot(identical(sess_loaded_source_revision(), revision))",
    "    actual <- getNamespaceInfo(asNamespace('sess'), 'path')",
    "    stopifnot(same_paths(actual, file.path(managed_library, 'sess')))",
    "    stopifnot(same_paths(.libPaths(), ordinary))",
    "  } else if (mode == 'parallel_failure') {",
    "    result <- tryCatch(attach_sess(timeout=10), error=identity)",
    "    stopifnot(inherits(result, 'error'), !('sess' %in% loadedNamespaces()))",
    "    stopifnot(file.exists(file.path(managed_library, 'sess', 'DESCRIPTION')))",
    "    stopifnot(!file.exists(ready_path), !dir.exists(lock_path))",
    "    stopifnot(same_paths(.libPaths(), ordinary))",
    "  } else {",
    "    result <- attach_sess(timeout=timeout, setup_timeout=parallel_setup_timeout)",
    "    stopifnot(identical(result, FALSE), !('sess' %in% loadedNamespaces()))",
    "    if (mode == 'parallel_retry') stopifnot(file.exists(file.path(managed_library, 'sess', 'DESCRIPTION')))",
    "    else stopifnot(!file.exists(file.path(managed_library, 'sess', 'DESCRIPTION'))) ",
    "    stopifnot(!file.exists(ready_path))",
    "    stopifnot(same_paths(.libPaths(), ordinary))",
    "  }",
    "} else if (mode == 'lock_timeout') {",
    "  lock <- file.path(dirname(managed_library), '.setup-lock')",
    "  lock_marker <- file.path(lock, 'foreign-owner')",
    "  stopifnot(dir.exists(lock), file.exists(lock_marker))",
    "  result <- tryCatch(attach_sess(timeout=0, setup_timeout=0.5), error=identity)",
    "  stopifnot(inherits(result, 'error'), grepl('Timed out waiting for another sess setup',",
    "                                                conditionMessage(result), fixed=TRUE))",
    "  stopifnot(dir.exists(lock), file.exists(lock_marker))",
    "  stopifnot(length(list.files(consent, pattern='\\\\.request$')) == 0L)",
    "  stopifnot(!file.exists(ready_path))",
    "} else stop('unknown case')",
    "cat('manual attach case passed:', mode, '\\n')",
    "}",
    "if (nzchar(result_file)) {",
    "  tryCatch({ execute_case(); publish_result('ok') },",
    "    error=function(e) publish_result(paste0('error: ', conditionMessage(e))))",
    "} else execute_case()"
  ),
  runner
)

agent <- file.path(root, "consent-agent.R")
writeLines(
  c(
    "args <- commandArgs(TRUE)",
    "directory <- args[[1L]]; count <- as.integer(args[[2L]])",
    "answers <- strsplit(args[[3L]], ',', fixed=TRUE)[[1L]]",
    "log <- args[[4L]]; identity_log <- args[[5L]]",
    "status_log <- args[[6L]]; wait_marker <- args[[7L]]",
    "tryCatch({",
    "startup_helper <- Sys.getenv('VSCODE_R_SESS_STARTUP_HELPER', '')",
    "if (nzchar(startup_helper)) {",
    "  source(startup_helper)",
    "  inherited <- vscode_r_startup_existing('endpoint')",
    "  if (!is.null(inherited)) stop('child reused the parent startup context')",
    "}",
    "ids <- character(); identities <- character(); deadline <- Sys.time() + 30",
    "last_read_error <- ''; published_read_error <- ''",
    "while (length(ids) < count && Sys.time() < deadline) {",
    "  requests <- list.files(directory, pattern='\\\\.request$', full.names=TRUE)",
    "  for (request in requests) {",
    "    id <- sub('\\\\.request$', '', basename(request))",
    "    if (id %in% ids) next",
    "    # Windows can briefly refuse to open a request that still exists, for",
    "    # example while it is scanned or pending deletion. Retry it on the next",
    "    # poll and keep the reason in case the requests never become readable.",
    "    read_warnings <- character()",
    "    lines <- withCallingHandlers(",
    "      tryCatch(readLines(request, warn=FALSE), error=function(e) {",
    "        reason <- paste0('could not read ', request, ' (still exists): ',",
    "          paste(c(read_warnings, conditionMessage(e)), collapse='; '))",
    "        if (!file.exists(request)) return(NULL)",
    "        # Log a repeated failure once rather than on every poll.",
    "        if (!identical(reason, last_read_error)) message(reason)",
    "        last_read_error <<- reason",
    "        # Publish it for a parent that stops waiting before this agent's",
    "        # deadline, and try again on the next poll if that fails.",
    "        if (!identical(reason, published_read_error)) {",
    "          published <- tempfile(tmpdir=dirname(status_log))",
    "          renamed <- tryCatch({",
    "            writeLines(reason, published)",
    "            file.rename(published, paste0(status_log, '.read-error'))",
    "          }, error=function(e) FALSE, warning=function(w) FALSE)",
    "          if (isTRUE(renamed)) published_read_error <<- reason else unlink(published)",
    "        }",
    "        NULL",
    "      }),",
    "      warning=function(w) {",
    "        read_warnings <<- c(read_warnings, conditionMessage(w))",
    "        invokeRestart('muffleWarning')",
    "      })",
    "    if (is.null(lines)) next",
    "    if (length(lines) != 5L || lines[[1L]] != 'vscode-r-sess-consent-v1' ||",
    "        lines[[2L]] != id) stop('bad request')",
    "    if (nzchar(wait_marker) && !file.exists(wait_marker)) next",
    "    ids <- c(ids, id); temporary <- tempfile(tmpdir=directory)",
    "    identities <- c(identities, lines[[4L]])",
    "    answer <- answers[[min(length(ids), length(answers))]]",
    "    writeLines(answer, temporary)",
    "    response <- file.path(directory, paste0(id, '.response'))",
    "    if (!file.rename(temporary, response)) stop('response rename failed')",
    "  }",
    "  Sys.sleep(0.025)",
    "}",
    "if (length(ids) != count) stop(paste0('timed out waiting for consent requests',",
    "  if (nzchar(last_read_error)) paste0('; last read failure: ', last_read_error) else ''))",
    "writeLines(ids, log)",
    "writeLines(identities, identity_log)",
    "writeLines('ok', status_log)",
    "}, error=function(e) {",
    "writeLines(paste0('error: ', conditionMessage(e)), status_log)",
    "})"
  ),
  agent
)

r_binary <- file.path(R.home("bin"), if (.Platform$OS.type == "windows") "R.exe" else "R")
r_literal <- function(value) {
  encodeString(value, quote = "\"")
}
read_child_logs <- function(paths) {
  read_log <- function(path) {
    # Windows can deny reads while a child still has its redirected stream open.
    suppressWarnings(tryCatch(
      readLines(path, warn = FALSE),
      error = function(e) paste("could not read", path)
    ))
  }
  c(read_log(paths$stdout), read_log(paths$stderr))
}
# The agent publishes each read failure next to its status as it happens, so
# a parent that stops waiting before the agent's own deadline can report it.
agent_read_error <- function(status) {
  path <- paste0(status, ".read-error")
  if (!file.exists(path)) {
    return(character())
  }
  suppressWarnings(tryCatch(
    readLines(path, warn = FALSE),
    error = function(e) paste("could not read", path)
  ))
}
# Rscript truncates a long error message, so the subprocess logs go to stderr
# and the error itself stays short. `requesters` are the children whose
# requests the agent answers; their output can show where a request failed or
# stalled.
consent_agent_failure <- function(message, paths, requesters = list(), timed_out = FALSE) {
  write_logs <- function(label, child) {
    cat(
      paste0(label, " output:\n"),
      paste0(read_child_logs(child), "\n"),
      sep = "",
      file = stderr()
    )
  }
  write_logs("consent agent", paths)
  for (child in requesters) {
    write_logs("requester", child)
  }
  read_error <- if (timed_out) agent_read_error(paths$status) else character()
  if (length(read_error)) {
    cat("last consent read failure:\n", paste0(read_error, "\n"), sep = "", file = stderr())
    message <- paste0(message, "; last read failure: ", paste(read_error, collapse = " "))
  }
  stop(message, call. = FALSE)
}
run_case <- function(mode) {
  case_root <- file.path(root, mode)
  dir.create(case_root)
  startup_status <- file.path(case_root, "profile.status")
  consent <- file.path(case_root, "consent")
  dir.create(consent)
  profile_modes <- c("profile_exact", "profile_decline", "profile_approve")
  startup <- mode %in% profile_modes
  if (startup) {
    normal <- file.path(case_root, "normal library")
    project <- file.path(case_root, "project library")
    managed_root <- file.path(case_root, "vscode-R")
    dir.create(normal)
    dir.create(project)
    user_profile <- file.path(case_root, "user.Rprofile")
    baseline <- file.path(case_root, "profile-libraries.rds")
    marker <- file.path(case_root, "user-profile-ran")
    writeLines(
      c(
        paste0(".libPaths(c(", r_literal(project), ", .libPaths()))"),
        paste0("saveRDS(.libPaths(), ", r_literal(baseline), ")"),
        paste0("file.create(", r_literal(marker), ")")
      ),
      user_profile
    )
    startup_profile <- file.path(case_root, "startup.Rprofile")
    startup_status <- file.path(case_root, "profile.status")
    production_profile <- file.path(getwd(), "R", "profile.R")
    writeLines(
      c(
        "Sys.setenv(R_PROFILE_USER_OLD=Sys.getenv('VSCODE_R_TEST_USER_PROFILE'))",
        paste0(".libPaths(c(Sys.getenv('VSCODE_R_TEST_NORMAL_LIBRARY'), .libPaths()))"),
        "source(Sys.getenv('VSCODE_R_TEST_PROFILE'))"
      ),
      startup_profile
    )
    managed_library <- sess_managed_library(managed_root, revision)
    install_library <- if (mode == "profile_exact") {
      normal
    } else {
      file.path(managed_root, "fixture-other-platform", "99.99", strrep("a", 40), "library")
    }
    dir.create(install_library, recursive = TRUE, showWarnings = FALSE)
    if (mode %in% c("profile_decline", "profile_approve")) {
      wrong_sess <- file.path(install_library, "sess")
      dir.create(wrong_sess, recursive = TRUE)
      writeLines(
        c("Package: sess", "Version: 1.0.0", paste0("Config/vscode-R/source-revision: ", revision)),
        file.path(wrong_sess, "DESCRIPTION")
      )
    } else {
      utils::install.packages(
        pkg,
        repos = NULL,
        type = "source",
        lib = install_library,
        quiet = TRUE
      )
    }
    if (mode == "profile_exact") {
      unlink(consent, recursive = TRUE)
    }
    profile_environment <- c(
      R_PROFILE_USER = startup_profile,
      VSCODE_R_TEST_USER_PROFILE = user_profile,
      VSCODE_R_TEST_NORMAL_LIBRARY = normal,
      VSCODE_R_TEST_PROFILE = production_profile,
      VSCODE_R_SESS_PKG_PATH = pkg,
      VSCODE_R_SESS_SOURCE_HELPER = file.path(getwd(), "R", "sess_source.R"),
      VSCODE_R_SESS_ATTACH_HELPER = file.path(getwd(), "R", "attach_sess.R"),
      VSCODE_R_SESS_INSTALLER_HELPER = file.path(getwd(), "R", "sess-package-install.R"),
      VSCODE_R_SESS_ROOT = managed_root,
      VSCODE_R_SESS_CONSENT_DIRECTORY = consent,
      VSCODE_R_SESS_STARTUP_FILE = startup_status,
      VSCODE_R_SESS_STARTUP_TOKEN = paste0(strrep("c", 32L)),
      VSCODE_R_SESS_STARTUP_ENDPOINT = "endpoint",
      VSCODE_R_SESS_STARTUP_HELPER = file.path(getwd(), "R", "terminal-startup.R")
    )
    profile_keys <- names(profile_environment)
    previous_environment <- Sys.getenv(profile_keys, unset = NA_character_)
    on.exit(
      {
        Sys.unsetenv(profile_keys)
        if (!all(is.na(previous_environment))) {
          do.call(Sys.setenv, as.list(previous_environment[!is.na(previous_environment)]))
        }
      },
      add = TRUE
    )
    do.call(Sys.setenv, as.list(profile_environment))
  }
  consent_modes <- c("markers", "mismatch", "profile_decline", "profile_approve")
  if (mode %in% consent_modes) {
    log <- file.path(case_root, "consent-ids")
    identity_log <- file.path(case_root, "runtime-identities")
    status_log <- file.path(case_root, "consent-agent-status")
    count <- if (mode %in% c("markers", "profile_decline")) 2L else 1L
    answer <- switch(
      mode,
      profile_approve = "approve",
      profile_decline = "decline,approve",
      "decline"
    )
    release_marker <- if (mode %in% c("profile_decline", "profile_approve")) {
      file.path(case_root, "release-profile-consent")
    } else {
      ""
    }
    system2(
      r_binary,
      shQuote(c(
        "--vanilla",
        "--slave",
        paste0("--file=", agent),
        "--args",
        consent,
        as.character(count),
        answer,
        log,
        identity_log,
        status_log,
        release_marker
      )),
      wait = FALSE,
      stdout = file.path(case_root, "consent-agent-stdout"),
      stderr = file.path(case_root, "consent-agent-stderr")
    )
  }
  flags <- if (startup) {
    c("--no-site-file", "--no-environ", "--slave", "--no-save", "--no-restore")
  } else {
    c("--vanilla", "--slave", "--no-save", "--no-restore")
  }
  if (mode %in% c("profile_decline", "profile_approve")) {
    result_file <- file.path(case_root, "startup-runner-result")
    stdout_path <- file.path(case_root, "startup-runner-stdout")
    stderr_path <- file.path(case_root, "startup-runner-stderr")
    system2(
      r_binary,
      shQuote(c(
        flags,
        paste0("--file=", runner),
        "--args",
        mode,
        case_root,
        pkg,
        revision,
        mismatch,
        "",
        result_file
      )),
      wait = FALSE,
      stdout = stdout_path,
      stderr = stderr_path
    )
    deadline <- Sys.time() + 10
    requests <- character()
    while (!length(requests) && Sys.time() < deadline) {
      requests <- list.files(consent, pattern = "\\.request$", full.names = TRUE)
      if (!length(requests)) Sys.sleep(0.01)
    }
    if (!length(requests)) {
      stop("profile startup did not publish a consent request")
    }
    startup_record <- readLines(startup_status, warn = FALSE)
    stopifnot(
      length(startup_record) == 6L,
      startup_record[[1L]] == "vscode-r-terminal-startup-v1",
      startup_record[[2L]] == Sys.getenv("VSCODE_R_SESS_STARTUP_TOKEN"),
      grepl("^[A-Za-z0-9_-]{16,64}$", startup_record[[3L]]),
      grepl("^[1-9][0-9]*$", startup_record[[4L]]),
      startup_record[[5L]] == "endpoint",
      startup_record[[6L]] == "pending"
    )
    file.create(release_marker)
    deadline <- Sys.time() + 30
    while (!file.exists(result_file) && Sys.time() < deadline) {
      Sys.sleep(0.01)
    }
    if (!file.exists(result_file)) {
      child_output <- read_child_logs(list(stdout = stdout_path, stderr = stderr_path))
      stop(paste(mode, "startup child timed out; output:", paste(child_output, collapse = "\n")))
    }
    child_result <- readLines(result_file, warn = FALSE)
    if (!identical(child_result, "ok")) {
      child_output <- read_child_logs(list(stdout = stdout_path, stderr = stderr_path))
      stop(paste(
        mode,
        "startup child failed:",
        paste(child_result, collapse = " "),
        "output:",
        paste(child_output, collapse = "\n")
      ))
    }
  } else {
    output <- suppressWarnings(system2(
      r_binary,
      shQuote(c(
        flags,
        paste0("--file=", runner),
        "--args",
        mode,
        case_root,
        pkg,
        revision,
        mismatch,
        "",
        ""
      )),
      stdout = TRUE,
      stderr = TRUE
    ))
    status <- attr(output, "status")
    if (!is.null(status) && status != 0L) stop(paste(output, collapse = "\n"))
  }
  if (mode %in% consent_modes) {
    status_path <- file.path(case_root, "consent-agent-status")
    agent_paths <- list(
      status = status_path,
      stdout = file.path(case_root, "consent-agent-stdout"),
      stderr = file.path(case_root, "consent-agent-stderr")
    )
    deadline <- Sys.time() + 5
    while (!file.exists(status_path) && Sys.time() < deadline) {
      Sys.sleep(0.01)
    }
    if (!file.exists(status_path)) {
      consent_agent_failure(
        paste("consent agent did not finish:", mode),
        agent_paths,
        timed_out = TRUE
      )
    }
    agent_status <- readLines(status_path, warn = FALSE)
    if (!identical(agent_status, "ok")) {
      consent_agent_failure(
        paste("consent agent failed in", mode, ":", paste(agent_status, collapse = " ")),
        agent_paths
      )
    }
    log_path <- file.path(case_root, "consent-ids")
    ids <- readLines(log_path, warn = FALSE)
    expected_count <- if (mode %in% c("markers", "profile_decline")) 2L else 1L
    stopifnot(length(ids) == expected_count, !anyDuplicated(ids))
    stopifnot(all(grepl("^[A-Za-z0-9_-]{16,64}$", ids)))
    identity_log <- file.path(case_root, "runtime-identities")
    runtime_identity <- readLines(identity_log, warn = FALSE)
    minor <- strsplit(R.version$minor, ".", fixed = TRUE)[[1L]][1L]
    expected_runtime <- paste(
      R.version$platform,
      paste(R.version$major, minor, sep = "."),
      sep = "|"
    )
    stopifnot(length(runtime_identity) == expected_count)
    stopifnot(all(runtime_identity == expected_runtime))
  }
}

for (mode in c(
  "mismatch",
  "exact",
  "prepared",
  "markers",
  "profile_exact",
  "profile_decline",
  "profile_approve"
)) {
  run_case(mode)
}

wait_for_file <- function(path, seconds, description) {
  deadline <- Sys.time() + seconds
  while (!file.exists(path) && Sys.time() < deadline) {
    Sys.sleep(0.01)
  }
  if (!file.exists(path)) stop(paste("Timed out waiting for", description))
}

wait_for_request <- function(directory, seconds) {
  deadline <- Sys.time() + seconds
  requests <- character()
  while (!length(requests) && Sys.time() < deadline) {
    requests <- list.files(directory, pattern = "\\.request$", full.names = TRUE)
    if (!length(requests)) Sys.sleep(0.01)
  }
  if (!length(requests)) {
    stop("Timed out waiting for owner consent request")
  }
  requests[[1L]]
}

start_consent_agent <- function(
  case_root,
  answer,
  wait_marker = "",
  label = "consent",
  count = 1L,
  script = agent
) {
  consent <- file.path(case_root, "consent")
  log <- file.path(case_root, paste0(label, "-ids"))
  identity_log <- file.path(case_root, paste0(label, "-identities"))
  status <- file.path(case_root, paste0(label, "-status"))
  stdout <- file.path(case_root, paste0(label, "-stdout"))
  stderr <- file.path(case_root, paste0(label, "-stderr"))
  system2(
    r_binary,
    shQuote(c(
      "--vanilla",
      "--slave",
      paste0("--file=", script),
      "--args",
      consent,
      as.character(count),
      answer,
      log,
      identity_log,
      status,
      wait_marker
    )),
    wait = FALSE,
    stdout = stdout,
    stderr = stderr
  )
  list(log = log, identity_log = identity_log, status = status, stdout = stdout, stderr = stderr)
}

wait_for_agent <- function(paths, count = 1L, requesters = list(), seconds = 10) {
  deadline <- Sys.time() + seconds
  while (!file.exists(paths$status) && Sys.time() < deadline) {
    Sys.sleep(0.01)
  }
  if (!file.exists(paths$status)) {
    consent_agent_failure(
      "Timed out waiting for consent-agent completion",
      paths,
      requesters,
      timed_out = TRUE
    )
  }
  result <- readLines(paths$status, warn = FALSE)
  if (!identical(result, "ok")) {
    consent_agent_failure(
      paste("Consent agent failed:", paste(result, collapse = " ")),
      paths,
      requesters
    )
  }
  ids <- readLines(paths$log, warn = FALSE)
  identities <- readLines(paths$identity_log, warn = FALSE)
  stopifnot(length(ids) == count, !anyDuplicated(ids), all(grepl("^[A-Za-z0-9_-]{16,64}$", ids)))
  minor <- strsplit(R.version$minor, ".", fixed = TRUE)[[1L]][1L]
  expected_runtime <- paste(R.version$platform, paste(R.version$major, minor, sep = "."), sep = "|")
  stopifnot(identical(identities, rep(expected_runtime, count)))
  ids
}

# Force the list/read race instead of relying on platform scheduling: one request
# vanishes after listing, and a handled request remains while the next arrives.
scan_root <- file.path(root, "consent-scan-race")
scan_consent <- file.path(scan_root, "consent")
dir.create(scan_consent, recursive = TRUE)
expired_id <- paste0(strrep("0", 16), "expired")
first_id <- strrep("a", 20)
second_id <- strrep("b", 20)
expired_request <- file.path(scan_consent, paste0(expired_id, ".request"))
first_request <- file.path(scan_consent, paste0(first_id, ".request"))
second_request <- file.path(scan_consent, paste0(second_id, ".request"))
first_response <- file.path(scan_consent, paste0(first_id, ".response"))
scan_reads <- file.path(scan_root, "first-request-reads")
request_lines <- function(id) {
  c("vscode-r-sess-consent-v1", id, revision, sess_runtime_identity(), "missing")
}
writeLines(request_lines(expired_id), expired_request)
writeLines(request_lines(first_id), first_request)
scan_agent <- file.path(scan_root, "raced-agent.R")
writeLines(
  c(
    paste0("expired <- ", r_literal(expired_request)),
    paste0("first <- ", r_literal(first_request)),
    paste0("second <- ", r_literal(second_request)),
    paste0("response <- ", r_literal(first_response)),
    "reads <- 0L",
    "list.files <- function(...) {",
    paste0(
      "  if (file.exists(response) && !file.exists(second)) writeLines(",
      "c(",
      paste(vapply(request_lines(second_id), r_literal, ""), collapse = ", "),
      "), second)"
    ),
    "  files <- base::list.files(...)",
    "  if (expired %in% files) unlink(expired)",
    "  files",
    "}",
    "readLines <- function(con, ...) {",
    "  if (identical(con, first)) {",
    "    reads <<- reads + 1L",
    "    if (reads > 1L) stop('handled request read twice')",
    "  }",
    "  base::readLines(con, ...)",
    "}",
    paste0("source(", r_literal(agent), ")"),
    paste0("writeLines(as.character(reads), ", r_literal(scan_reads), ")")
  ),
  scan_agent
)
scan_paths <- start_consent_agent(scan_root, "decline", count = 2L, script = scan_agent)
scan_ids <- wait_for_agent(scan_paths, count = 2L)
wait_for_file(scan_reads, 5, "consent scan fixture completion")
stopifnot(
  identical(scan_ids, c(first_id, second_id)),
  !file.exists(expired_request),
  identical(readLines(scan_reads), "1")
)

# A request that exists but cannot be opened, as Windows can report while
# another process holds or deletes it, is retried until it becomes readable.
# While it cannot be read, a parent that stops waiting reports the reason.
retry_read_root <- file.path(root, "consent-read-retry")
retry_read_consent <- file.path(retry_read_root, "consent")
dir.create(retry_read_consent, recursive = TRUE)
blocked_id <- strrep("c", 20)
blocked_request <- file.path(retry_read_consent, paste0(blocked_id, ".request"))
blocked_response <- file.path(retry_read_consent, paste0(blocked_id, ".response"))
retry_reads <- file.path(retry_read_root, "blocked-request-reads")
retry_release <- file.path(retry_read_root, "release-blocked-request")
writeLines(request_lines(blocked_id), blocked_request)
retry_read_agent <- file.path(retry_read_root, "blocked-agent.R")
writeLines(
  c(
    paste0("blocked <- ", r_literal(blocked_request)),
    paste0("release <- ", r_literal(retry_release)),
    "reads <- 0L",
    "readLines <- function(con, ...) {",
    "  if (identical(con, blocked)) {",
    "    reads <<- reads + 1L",
    "    if (!file.exists(release)) {",
    "      warning('cannot open file: Permission denied')",
    "      stop('cannot open the connection')",
    "    }",
    "  }",
    "  base::readLines(con, ...)",
    "}",
    paste0("source(", r_literal(agent), ")"),
    paste0("result <- tempfile(tmpdir=", r_literal(retry_read_root), ")"),
    "writeLines(c(as.character(reads), last_read_error), result)",
    paste0("file.rename(result, ", r_literal(retry_reads), ")")
  ),
  retry_read_agent
)
retry_read_paths <- start_consent_agent(retry_read_root, "decline", script = retry_read_agent)
wait_for_file(paste0(retry_read_paths$status, ".read-error"), 10, "published consent read failure")
reported_logs <- textConnection("reported_log_lines", "w", local = TRUE)
sink(reported_logs, type = "message")
reported <- tryCatch(wait_for_agent(retry_read_paths, seconds = 0), error = identity)
sink(type = "message")
close(reported_logs)
stopifnot(
  inherits(reported, "error"),
  grepl(
    "last read failure: could not read .*cannot open file: Permission denied; cannot open the connection",
    conditionMessage(reported)
  ),
  any(reported_log_lines == "consent agent output:")
)
invisible(file.create(retry_release))
retry_read_ids <- wait_for_agent(retry_read_paths)
wait_for_file(retry_reads, 5, "consent read retry fixture completion")
retry_read_result <- readLines(retry_reads)
stopifnot(
  identical(retry_read_ids, blocked_id),
  as.integer(retry_read_result[[1L]]) >= 2L,
  grepl(
    "cannot open file: Permission denied; cannot open the connection",
    retry_read_result[[2L]],
    fixed = TRUE
  ),
  identical(readLines(blocked_response), "decline")
)

# A long agent log does not hide the requester output.
log_check_root <- file.path(root, "consent-failure-logs")
dir.create(log_check_root)
log_check_paths <- function(name) {
  list(
    status = file.path(log_check_root, paste0(name, "-status")),
    stdout = file.path(log_check_root, paste0(name, "-stdout")),
    stderr = file.path(log_check_root, paste0(name, "-stderr"))
  )
}
log_check_agent <- log_check_paths("agent")
log_check_requester <- log_check_paths("requester")
writeLines(sprintf("agent line %d %s", 1:60, strrep("x", 100)), log_check_agent$stderr)
writeLines(character(), log_check_agent$stdout)
writeLines("distinctive requester line", log_check_requester$stderr)
writeLines(character(), log_check_requester$stdout)
writeLines("error: injected", log_check_agent$status)
reported_logs <- textConnection("reported_log_lines", "w", local = TRUE)
sink(reported_logs, type = "message")
reported <- tryCatch(
  consent_agent_failure("injected failure", log_check_agent, list(log_check_requester)),
  error = identity
)
sink(type = "message")
close(reported_logs)
stopifnot(
  identical(conditionMessage(reported), "injected failure"),
  any(reported_log_lines == sprintf("agent line 60 %s", strrep("x", 100))),
  any(reported_log_lines == "distinctive requester line")
)

start_parallel_child <- function(case_root, mode, role, result_file, install_helper = "") {
  environment_names <- c("VSCODE_R_TEST_INSTALL_HELPER", "VSCODE_R_TEST_REQUEST_LOG")
  previous <- Sys.getenv(environment_names, unset = NA_character_)
  do.call(
    Sys.setenv,
    as.list(c(
      VSCODE_R_TEST_INSTALL_HELPER = install_helper,
      VSCODE_R_TEST_REQUEST_LOG = file.path(case_root, "published-requests")
    ))
  )
  on.exit({
    Sys.unsetenv(environment_names)
    if (!all(is.na(previous))) do.call(Sys.setenv, as.list(previous[!is.na(previous)]))
  })
  stdout <- file.path(case_root, paste0(role, "-stdout"))
  stderr <- file.path(case_root, paste0(role, "-stderr"))
  system2(
    r_binary,
    shQuote(c(
      "--vanilla",
      "--slave",
      paste0("--file=", runner),
      "--args",
      mode,
      case_root,
      pkg,
      revision,
      mismatch,
      role,
      result_file
    )),
    wait = FALSE,
    stdout = stdout,
    stderr = stderr
  )
  list(result = result_file, stdout = stdout, stderr = stderr)
}

wait_for_child <- function(paths, description) {
  # Must exceed the parallel follower's setup budget so its own diagnostic wins.
  deadline <- Sys.time() + parallel_setup_timeout + 30
  while (!file.exists(paths$result) && Sys.time() < deadline) {
    Sys.sleep(0.01)
  }
  if (!file.exists(paths$result)) {
    child_output <- read_child_logs(paths)
    stop(paste(description, "timed out; child output:", paste(child_output, collapse = "\n")))
  }
  result <- readLines(paths$result, warn = FALSE)
  if (!identical(result, "ok")) {
    child_output <- read_child_logs(paths)
    stop(paste(
      description,
      "failed:",
      paste(result, collapse = " "),
      "child output:",
      paste(child_output, collapse = "\n")
    ))
  }
  invisible(TRUE)
}

run_parallel_setup <- function(approve) {
  mode <- if (approve) "parallel_approve" else "parallel_decline"
  case_root <- file.path(root, mode)
  dir.create(case_root)
  consent <- file.path(case_root, "consent")
  dir.create(consent)
  managed_root <- file.path(case_root, "vscode-R")
  managed_library <- sess_managed_library(managed_root, revision)
  lock_path <- file.path(dirname(managed_library), ".setup-lock")
  ready_path <- file.path(dirname(managed_library), ".ready")
  owner_ready <- file.path(case_root, "owner-lock-ready")
  follower_observed <- file.path(case_root, "follower-observed-lock")
  install_complete <- file.path(case_root, "install-complete")
  description_visible <- file.path(case_root, "install-description-visible")
  install_release <- file.path(case_root, "allow-install-complete")
  install_log <- file.path(case_root, "install-invocations")
  load_log <- file.path(case_root, "load-log")
  install_helper <- file.path(case_root, "blocking-installer.R")
  writeLines(
    c(
      "sess_install <- function(pkg_path, library, repo) {",
      paste0("  cat('install\\n', file=", r_literal(install_log), ", append=TRUE)"),
      "  test_vars <- c('VSCODE_R_TEST_ROLE', 'VSCODE_R_TEST_LOCK_OWNER',",
      "                 'VSCODE_R_TEST_LOAD_LOG', 'VSCODE_R_TEST_INSTALL_COMPLETE')",
      "  previous <- Sys.getenv(test_vars, unset=NA_character_)",
      "  Sys.unsetenv(test_vars)",
      "  on.exit({",
      "    Sys.unsetenv(test_vars)",
      "    if (any(!is.na(previous))) do.call(Sys.setenv, as.list(previous[!is.na(previous)]))",
      "  }, add=TRUE)",
      "  utils::install.packages(pkg_path, repos=NULL, type='source', lib=library, quiet=TRUE)",
      paste0(
        "  if (!file.exists(file.path(library, 'sess', 'DESCRIPTION'))) stop('install failed')"
      ),
      paste0("  file.create(", r_literal(description_visible), ")"),
      paste0("  deadline <- Sys.time() + 60; release <- ", r_literal(install_release)),
      "  while (!file.exists(release) && Sys.time() < deadline) Sys.sleep(0.01)",
      "  if (!file.exists(release)) stop('installer fixture release timed out')",
      paste0("  file.create(", r_literal(install_complete), ")"),
      "}"
    ),
    install_helper
  )

  agent_paths <- start_consent_agent(
    case_root,
    if (approve) "approve" else "decline",
    follower_observed
  )
  owner_result <- file.path(case_root, "owner-result")
  follower_result <- file.path(case_root, "follower-result")
  owner <- start_parallel_child(case_root, mode, "owner", owner_result, install_helper)
  wait_for_file(owner_ready, 10, "owner setup lock")
  wait_for_request(consent, 10)
  follower <- start_parallel_child(case_root, mode, "follower", follower_result)
  wait_for_file(follower_observed, 10, "follower observation of the held setup lock")

  if (approve) {
    wait_for_file(
      description_visible,
      parallel_setup_timeout - 30,
      "installed package metadata while owner holds lock"
    )
    stopifnot(dir.exists(lock_path), file.exists(file.path(managed_library, "sess", "DESCRIPTION")))
    stopifnot(!file.exists(load_log), !file.exists(ready_path))
    file.create(install_release)
    wait_for_file(install_complete, 60, "installer verification completion")
  }
  wait_for_child(owner, paste(mode, "role=owner"))
  wait_for_child(follower, paste(mode, "role=follower"))
  request_ids <- wait_for_agent(agent_paths, requesters = list(owner, follower))
  published_requests <- readLines(file.path(case_root, "published-requests"), warn = FALSE)
  stopifnot(length(published_requests) == 1L)
  stopifnot(length(list.files(consent, pattern = "\\.(request|response)$")) == 0L)
  stopifnot(!dir.exists(lock_path))
  if (approve) {
    stopifnot(length(readLines(install_log, warn = FALSE)) == 1L)
    stopifnot(file.exists(install_complete), file.exists(load_log))
    stopifnot(identical(readLines(ready_path, warn = FALSE), revision))
    loads <- readLines(load_log, warn = FALSE)
    if (!identical(sort(loads), c("follower", "owner"))) {
      stop(paste("unexpected package load sequence:", paste(loads, collapse = ", ")))
    }
  } else {
    stopifnot(!file.exists(install_log), !dir.exists(managed_library))
    stopifnot(!file.exists(load_log), !file.exists(ready_path))

    third_agent <- start_consent_agent(case_root, "decline", label = "third-consent")
    third_result <- file.path(case_root, "third-result")
    third <- start_parallel_child(case_root, "parallel_third", "third", third_result)
    wait_for_child(third, "parallel_third role=third after decline")
    third_id <- wait_for_agent(third_agent, requesters = list(third))
    stopifnot(!identical(third_id, request_ids))
    published_requests <- readLines(file.path(case_root, "published-requests"), warn = FALSE)
    stopifnot(length(published_requests) == 2L)
    stopifnot(length(list.files(consent, pattern = "\\.(request|response)$")) == 0L)
    stopifnot(!dir.exists(lock_path), !dir.exists(managed_library))
    stopifnot(!file.exists(install_log), !file.exists(load_log), !file.exists(ready_path))
  }
}

run_parallel_setup(TRUE)
run_parallel_setup(FALSE)

run_failed_install <- function() {
  case_root <- file.path(root, "parallel-failed-install")
  dir.create(case_root)
  dir.create(file.path(case_root, "consent"))
  managed_library <- sess_managed_library(file.path(case_root, "vscode-R"), revision)
  lock_path <- file.path(dirname(managed_library), ".setup-lock")
  ready_path <- file.path(dirname(managed_library), ".ready")
  request_log <- file.path(case_root, "published-requests")
  failure_helper <- file.path(case_root, "failing-installer.R")
  dir.create(managed_library, recursive = TRUE)
  utils::install.packages(pkg, repos = NULL, type = "source", lib = managed_library, quiet = TRUE)
  existing_description <- file.path(managed_library, "sess", "DESCRIPTION")
  description <- read.dcf(existing_description)
  description[1L, "Config/vscode-R/source-revision"] <- mismatch
  write.dcf(description, existing_description)
  writeLines(revision, ready_path)
  writeLines(
    c(
      "sess_install <- function(pkg_path, library, repo) {",
      "  test_vars <- c('VSCODE_R_TEST_ROLE', 'VSCODE_R_TEST_LOCK_OWNER',",
      "                 'VSCODE_R_TEST_LOAD_LOG', 'VSCODE_R_TEST_INSTALL_COMPLETE')",
      "  previous <- Sys.getenv(test_vars, unset=NA_character_)",
      "  Sys.unsetenv(test_vars)",
      "  on.exit({",
      "    Sys.unsetenv(test_vars)",
      "    if (any(!is.na(previous))) do.call(Sys.setenv, as.list(previous[!is.na(previous)]))",
      "  }, add=TRUE)",
      "  utils::install.packages(pkg_path, repos=NULL, type='source', lib=library, quiet=TRUE)",
      "  if (!file.exists(file.path(library, 'sess', 'DESCRIPTION'))) stop('install failed')",
      "  stop('injected verification failure')",
      "}"
    ),
    failure_helper
  )

  first_agent <- start_consent_agent(case_root, "approve", label = "failure-consent")
  first_result <- file.path(case_root, "failure-result")
  first <- start_parallel_child(
    case_root,
    "parallel_failure",
    "failure-owner",
    first_result,
    failure_helper
  )
  wait_for_child(first, "parallel_failure role=failure-owner")
  first_id <- wait_for_agent(first_agent, requesters = list(first))
  stopifnot(file.exists(file.path(managed_library, "sess", "DESCRIPTION")))
  stopifnot(identical(
    sess_source_revision(file.path(managed_library, "sess", "DESCRIPTION")),
    revision
  ))
  stopifnot(!file.exists(ready_path), !dir.exists(lock_path))
  stopifnot(length(readLines(request_log, warn = FALSE)) == 1L)

  retry_agent <- start_consent_agent(case_root, "decline", label = "retry-consent")
  retry_result <- file.path(case_root, "retry-result")
  retry <- start_parallel_child(case_root, "parallel_retry", "retry", retry_result)
  wait_for_child(retry, "parallel_retry role=retry after failed setup")
  retry_id <- wait_for_agent(retry_agent, requesters = list(retry))
  stopifnot(!identical(first_id, retry_id))
  stopifnot(length(readLines(request_log, warn = FALSE)) == 2L)
  stopifnot(file.exists(file.path(managed_library, "sess", "DESCRIPTION")))
  stopifnot(!file.exists(ready_path), !dir.exists(lock_path))
  stopifnot(!file.exists(file.path(case_root, "load-log")))
}

run_failed_install()

timeout_root <- file.path(root, "foreign-lock-timeout")
dir.create(timeout_root)
timeout_lock <- file.path(
  dirname(sess_managed_library(file.path(timeout_root, "vscode-R"), revision)),
  ".setup-lock"
)
dir.create(timeout_lock, recursive = TRUE)
foreign_marker <- file.path(timeout_lock, "foreign-owner")
writeLines("preserve", foreign_marker)
timeout_result <- file.path(timeout_root, "result")
timeout_output <- suppressWarnings(system2(
  r_binary,
  shQuote(c(
    "--vanilla",
    "--slave",
    paste0("--file=", runner),
    "--args",
    "lock_timeout",
    timeout_root,
    pkg,
    revision,
    mismatch,
    "timeout",
    timeout_result
  )),
  stdout = TRUE,
  stderr = TRUE
))
if (!is.null(attr(timeout_output, "status")) && attr(timeout_output, "status") != 0L) {
  stop(paste(timeout_output, collapse = "\n"))
}
stopifnot(identical(readLines(timeout_result, warn = FALSE), "ok"))
stopifnot(dir.exists(timeout_lock), identical(readLines(foreign_marker, warn = FALSE), "preserve"))
stopifnot(!file.exists(file.path(dirname(timeout_lock), ".ready")))
# A terminal installs missing dependencies from every repository that the user's
# profile configures, in order.
local({
  case_root <- file.path(root, "configured-repositories")
  package <- file.path(case_root, "sess")
  consent <- file.path(case_root, "consent")
  for (directory in c(package, consent)) {
    dir.create(directory, recursive = TRUE)
  }
  writeLines(
    c(
      "Package: sess",
      "Version: 1.0.0",
      "Imports: sessmissingfixture",
      paste0("Config/vscode-R/source-revision: ", revision)
    ),
    file.path(package, "DESCRIPTION")
  )
  record <- file.path(case_root, "repositories.rds")
  installer_helper <- file.path(case_root, "installer.R")
  writeLines(
    c(
      readLines(file.path("R", "sess-package-install.R")),
      "sess_install_dependencies <- function(packages, library, repos) {",
      "  saveRDS(repos, Sys.getenv('VSCODE_R_TEST_REPOSITORIES'))",
      "  stop('recorded repositories')",
      "}"
    ),
    installer_helper
  )
  user_profile <- file.path(case_root, "user-profile.R")
  writeLines(
    c(
      "options(repos = c(P3M = 'https://p.invalid', CRAN = 'https://c.invalid'))",
      # The setup polls for the answer with Sys.sleep(), so approve from there.
      "Sys.sleep <- function(time) {",
      "  consent <- Sys.getenv('VSCODE_R_SESS_CONSENT_DIRECTORY')",
      "  requests <- list.files(consent, '[.]request$', full.names = TRUE)",
      "  for (request in requests) {",
      "    writeLines('approve', sub('request$', 'response', request))",
      "  }",
      "}"
    ),
    user_profile
  )
  environment <- c(
    R_PROFILE_USER = file.path(getwd(), "R", "profile.R"),
    R_PROFILE_USER_OLD = user_profile,
    VSCODE_R_SESS_PKG_PATH = package,
    VSCODE_R_SESS_SOURCE_HELPER = file.path(getwd(), "R", "sess_source.R"),
    VSCODE_R_SESS_ATTACH_HELPER = file.path(getwd(), "R", "attach_sess.R"),
    VSCODE_R_SESS_INSTALLER_HELPER = installer_helper,
    VSCODE_R_SESS_ROOT = file.path(case_root, "vscode-R"),
    VSCODE_R_SESS_CONSENT_DIRECTORY = consent,
    VSCODE_R_TEST_REPOSITORIES = record
  )
  previous <- Sys.getenv(names(environment), unset = NA_character_)
  on.exit(
    {
      Sys.unsetenv(names(environment))
      if (!all(is.na(previous))) do.call(Sys.setenv, as.list(previous[!is.na(previous)]))
    },
    add = TRUE
  )
  do.call(Sys.setenv, as.list(environment))
  output <- suppressWarnings(system2(
    r_binary,
    shQuote(c("--no-site-file", "--no-environ", "--slave", "--no-save", "-e", "invisible()")),
    stdout = TRUE,
    stderr = TRUE
  ))
  if (!file.exists(record)) {
    stop(paste(output, collapse = "\n"))
  }
  stopifnot(identical(readRDS(record), c(P3M = "https://p.invalid", CRAN = "https://c.invalid")))
})

unlink(root, recursive = TRUE)
cat("manual attach consent bridge tests passed\n")
