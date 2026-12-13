// esbuild embeds the generated resource in each runtime bundle. Node tests load
// it from dist after the normal compile step.
const nativeViewerSource = require('../../dist/resources/webr-viewers.json') as string;

export const viewerRunner = String.raw`
base::local({
${nativeViewerSource}

    .sess_env <- new.env(parent = emptyenv())
    .sess_env$interactive_connected <- TRUE
    "%||%" <- function(x, y) if (is.null(x)) y else x
    ipc_json <- function(value) jsonlite::toJSON(value, auto_unbox = TRUE, null = "null", force = TRUE, digits = NA)

    # Keep payloads as data throughout the bridge. JS reads a complete JSON
    # envelope from an R-owned file while R is paused in eval_js().
    send <- function(type, data) {
        json <- ipc_json(list(type = type, data = data))
        if (nchar(json, type = "bytes") > 2 * 1024^2)
            stop("Rich output exceeds 2 MiB. Display a smaller preview.")
        file <- tempfile("vscode-view-")
        on.exit(unlink(file))
        writeBin(charToRaw(enc2utf8(as.character(json))), file)
        file_json <- jsonlite::toJSON(file, auto_unbox = TRUE)
        webr::eval_js(paste0("(globalThis.Module.webr.channel.write(JSON.parse(",
            "globalThis.Module.FS.readFile(", file_json, ", {encoding:'utf8'}))), null)"))
        invisible(TRUE)
    }
    .jdv_supported <- function() TRUE
    .interactive_event <- function(type, data) send("vscode-r-display", data)

    show_dataview <- function(x, title = deparse(substitute(x))) {
        handle <- if (is.list(x) || is.matrix(x)) {
            vscodeRjdv::jdv_handle(x, mode = "paged")
        } else {
            # jdv supports vectors as children. The returned child retains its root.
            root <- vscodeRjdv::jdv_handle(list(x), mode = "paged")
            vscodeRjdv::jdv_handle_open(root, list(list(type = "index", index = 1L)), mode = "paged")
        }
        id <- .interactive_store_handle(handle)
        tryCatch({
            descriptor <- vscodeRjdv::jdv_handle_descriptor(handle, max_bytes = .interactive_page_bytes)
            send("vscode-r-viewer", list(handleId = id, title = paste(as.character(title), collapse = " "),
                descriptor = descriptor))
        }, error = function(error) {
            .interactive_handle_close(id)
            stop(error)
        })
        invisible(NULL)
    }

    # Replace both the attached export and the namespace export in this worker.
    # A user's own View binding in .GlobalEnv retains its usual precedence.
    for (env in list(asNamespace("utils"), as.environment("package:utils"))) {
        locked <- bindingIsLocked("View", env)
        if (locked) unlockBinding("View", env)
        tryCatch(assign("View", show_dataview, env), finally = if (locked) lockBinding("View", env))
    }

    inspect <- function(method, json) {
        params <- jsonlite::fromJSON(json, simplifyVector = FALSE)
        if (!is.character(params$handle_id) || length(params$handle_id) != 1L)
            stop("Invalid webR viewer handle.")
        result <- switch(method,
            jdv_handle_request = {
                params$max_bytes <- .interactive_page_bytes
                handle_jdv_request(params)
            },
            jdv_handle_close = handle_jdv_handle_close(params),
            webr_handle_open = {
                # An open panel has an authenticated handle ID. Child values
                # are selected by jdv's typed paths, without evaluating R code.
                handle <- .interactive_handle_entry(params$handle_id)$handle
                id <- params$handle_id
                if (length(params$path)) {
                    handle <- vscodeRjdv::jdv_handle_open(handle, params$path, mode = "paged")
                    id <- .interactive_store_handle(handle)
                }
                list(handleId = id, descriptor = vscodeRjdv::jdv_handle_descriptor(handle, max_bytes = .interactive_page_bytes))
            },
            stop("Unsupported webR viewer request.")
        )
        as.character(ipc_json(list(version = 1L, result = result)))
    }
    options(vscodeR.webR.richValue = .interactive_viewer_value, vscodeR.webR.inspect = inspect)
}, envir = base::new.env(parent = base::asNamespace("utils")))
`;
