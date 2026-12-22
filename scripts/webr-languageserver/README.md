# Rebuilding the bundled languageserver for webR

The archive contains the installed R namespace, its compiled parser, help and licenses. Run these commands from a vscode-R checkout after installing the locked JavaScript dependencies. Set `LANGUAGESERVER_REPO` to a local languageserver checkout that contains the `sourceRevision` in `src/webr/packages.json`.

## Compile the Wasm library

Use GNU Make, Python 3 and Emscripten 5.0.7. The target R 4.6.0 headers are available in the official webR 0.6.1 image. Copy them to a temporary directory, or set `R_INCLUDE` to the same headers in your existing webR SDK.

```sh
work=$(mktemp -d)
image=ghcr.io/r-wasm/webr@sha256:d03094d9e74d67b21da178fd2d5a5503bd32cb6e9ec7b867c548df533780ed91
container=$(docker create --platform linux/amd64 "$image")
docker cp "$container:/opt/webr/wasm/R-4.6.0/lib/R/include" "$work/include"
docker rm "$container"
R_INCLUDE="$work/include"
```

With the Emscripten SDK activated, compile the committed C sources with the package's `Makevars`. The compiler script checks both toolchain versions and writes the source tree ID beside `languageserver.so`.

```sh
revision=$(node -p "require('./src/webr/packages.json').find(p => p.name === 'languageserver').sourceRevision")
python3 scripts/webr-languageserver/compile-webr-languageserver.py \
  "$LANGUAGESERVER_REPO" "$revision" "$R_INCLUDE" "$work/languageserver.so"
```

## Assemble and verify the R package

The assembler runs the R installer phases inside the target webR worker. It loads the pinned dependency archives from `package-cache`, downloads any missing entries and verifies each SHA-256. An existing VS Code `reditorsupport.r/webr-packages` cache can also be supplied. The output includes the webR filesystem index.

```sh
node scripts/webr-languageserver/build-webr-languageserver.cjs \
  "$LANGUAGESERVER_REPO" "$revision" "$work/languageserver.so" \
  node_modules/webr/dist src/webr/packages.json "$work/package-cache" "$work/out"
```

The assembler prints the source revision, `src` tree, archive size and SHA-256. Compare the digest with the manifest. When updating the package, copy `languageserver.tgz` into `src/webr/resources/`, record its `sourceRevision` and `sha256`, and run the activation tests in [CONTRIBUTING.md](../../CONTRIBUTING.md#testing-the-webr-language-service).
