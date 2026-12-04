import type { WebR } from 'webr';
import { fileSystemBootstrap } from './fileSystemWorker';

/** Base R accepts functions for both editor and pager. Install them once so users
 * can override either option later, including an explicit editor= argument. */
export async function installWebRFileHooks(runtime: WebR): Promise<void> {
    await runtime.evalRVoid('webr::eval_js(script)', { env: { script: fileSystemBootstrap } });
    await runtime.evalRVoid(String.raw`
        base::local({
            send <- function(action, path, title = NULL, remove = FALSE) {
                payload <- jsonlite::toJSON(list(action = action, path = path.expand(path),
                    cwd = getwd(), title = title, remove = isTRUE(remove)), auto_unbox = TRUE, null = "null")
                encoded <- gsub("[[:space:]]", "", jsonlite::base64_enc(charToRaw(enc2utf8(as.character(payload)))))
                webr::eval_js(paste0("globalThis.Module.vscodeRFileHook('", encoded, "')"))
                invisible(NULL)
            }
            if (is.null(getOption("editor")) || identical(getOption("editor"), "vi")) {
                options(editor = function(file, title) {
                    if (length(file) > 32L) stop("Open at most 32 files at once.")
                    for (path in file) send("editor", path)
                    invisible(NULL)
                })
            }
            if (is.null(getOption("pager")) || identical(getOption("pager"), file.path(R.home("bin"), "pager"))) {
                options(pager = function(files, header, title, delete.file = FALSE) {
                    if (length(files) > 32L) stop("Open at most 32 pager files at once.")
                    for (path in files) send("pager", path, title, delete.file)
                    invisible(NULL)
                })
                if (is.null(getOption("help_type"))) options(help_type = "text")
            }
        }, envir = base::new.env(parent = base::baseenv()))
    `);
}
