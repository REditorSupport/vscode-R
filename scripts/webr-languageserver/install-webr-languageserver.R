# Run the R 4.6 installer phases in the target webR worker. The native library
# has already been cross-compiled; webR cannot start R CMD INSTALL subprocesses.
src <- "/src/languageserver"
lib <- "/compiled"
out <- file.path(lib, "languageserver")
stopifnot(as.character(getRversion()) == "4.6.0", R.version$platform == "wasm32-unknown-emscripten")
stopifnot(dir.create(out, recursive = TRUE), dir.create(file.path(out, "libs")))
stopifnot(file.copy("/tmp/languageserver.so", file.path(out, "libs")))
stopifnot(all(file.copy(file.path(src, c("NAMESPACE", "LICENSE", "NEWS.md", "README.md")), out)))
stopifnot(all(file.copy(
  list.files(file.path(src, "inst"), full.names = TRUE),
  out,
  recursive = TRUE
)))
.libPaths(c(lib, "/dependencies", .libPaths()))
setwd(src)
cat(
  paste(
    "RemoteUrl: https://github.com/REditorSupport/languageserver",
    paste("RemoteSha:", revision),
    sep = "\n"
  ),
  "\n",
  file = "DESCRIPTION",
  append = TRUE
)
tools:::.install_package_description(src, out, timestamp)
tools:::.install_package_code_files(src, out)
if (file.exists("R/sysdata.rda")) {
  tools:::sysdata2LazyLoadDB("R/sysdata.rda", file.path(out, "R"))
}
stopifnot(!dir.exists("data"), !dir.exists("vignettes"), !file.exists(".Rinstignore"))
Sys.setenv(R_ENABLE_JIT = "0")
invisible(compiler::enableJIT(0))
invisible(compiler::compilePKGS(1L))
compiler::setCompilerOptions(suppressUndefined = TRUE, suppressNoSuperAssignVar = TRUE)
tools:::makeLazyLoading("languageserver", lib, keep.source = FALSE, keep.parse.data = FALSE)
tools:::.install_package_Rd_objects(src, out, "UTF-8")
tools:::.writePkgIndices(src, out)
tools:::.install_package_indices(src, out)
tools:::.install_package_namespace_info(src, out)
stopifnot(all(file.exists(file.path(
  out,
  c("help/AnIndex", "Meta/package.rds", "R/languageserver.rdb", "R/languageserver.rdx")
))))
setwd(lib)
files <- file.path("languageserver", list.files(out, recursive = TRUE, all.files = TRUE))
dirs <- list.dirs("languageserver", recursive = TRUE)
Sys.setFileTime(c(files, dirs), as.POSIXct(timestamp, format = "%Y-%m-%d %H:%M:%S", tz = "UTC"))
utils::tar("/tmp/installed.tar", "languageserver", compression = "none", tar = "internal")
