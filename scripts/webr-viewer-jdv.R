stopifnot(as.character(getRversion()) == "4.6.0", R.version$platform == "wasm32-unknown-emscripten")
dir.create("/src")
dir.create("/binary")
utils::untar("/tmp/source.tar.gz", exdir = "/src", tar = "internal")
utils::untar("/tmp/binary.tgz", exdir = "/binary", tar = "internal")
src <- "/src/jdv"
lib <- "/compiled"
pkg <- "vscodeRjdv"
out <- file.path(lib, pkg)
dir.create(file.path(out, "libs"), recursive = TRUE)
stopifnot(file.copy("/binary/jdv/libs/jdv.so", file.path(out, "libs")))
stopifnot(all(file.copy(file.path(src, c("NAMESPACE", "LICENSE")), out)))
stopifnot(file.copy("/binary/jdv/COPYRIGHTS", out))
licenses <- file.path(out, "licenses")
dir.create(licenses)
stopifnot(all(file.copy(
  file.path(
    src,
    "src",
    "nanoarrow",
    c("LICENSE.txt", "NOTICE.txt", "flatcc-LICENSE.txt", "PROVENANCE.md")
  ),
  licenses
)))
setwd(src)
# Use an independent R namespace so the console can install and load its own jdv.
description <- read.dcf("DESCRIPTION")
description[, "Package"] <- pkg
write.dcf(description, "DESCRIPTION")
for (file in list.files("R", full.names = TRUE)) {
  code <- readLines(file)
  code <- gsub('asNamespace("jdv")', 'asNamespace("vscodeRjdv")', code, fixed = TRUE)
  code <- gsub('packageVersion("jdv")', 'packageVersion("vscodeRjdv")', code, fixed = TRUE)
  writeLines(code, file)
}
date <- "2026-12-07 00:00:00"
tools:::.install_package_description(src, out, date)
tools:::.install_package_code_files(src, out)
.libPaths(c(lib, .libPaths()))
Sys.setenv(R_ENABLE_JIT = "0")
invisible(compiler::enableJIT(0))
invisible(compiler::compilePKGS(1L))
tools:::makeLazyLoading(pkg, lib, keep.source = FALSE, keep.parse.data = FALSE)
tools:::.install_package_namespace_info(src, out)
stopifnot(is.environment(loadNamespace(pkg)), !"jdv" %in% loadedNamespaces())
setwd(lib)
files <- file.path(pkg, list.files(pkg, recursive = TRUE, all.files = TRUE))
Sys.setFileTime(c(files, list.dirs(pkg)), as.POSIXct(date, tz = "UTC"))
utils::tar("/tmp/viewer.tar", pkg, compression = "none", tar = "internal")
