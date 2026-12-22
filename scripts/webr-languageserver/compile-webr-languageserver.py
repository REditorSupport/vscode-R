"""Cross-compile the C library of a pinned languageserver revision for webR 0.6.1."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("repository", type=Path)
parser.add_argument("revision")
parser.add_argument("r_include", type=Path, help="installed 32-bit webR 4.6.0 R headers")
parser.add_argument("output", type=Path)
parser.add_argument("--emcc", default="emcc", help="Emscripten compiler from an activated 5.0.7 SDK")
args = parser.parse_args()
include = args.r_include.resolve()
# From /opt/webr/wasm/R-4.6.0/lib/R/include in ghcr.io/r-wasm/webr:v0.6.1.
target_config = "845529cce62c75f4f04d2667e0679c2e06213cc207656db6fde1606dc8151df3"
if hashlib.sha256((include / "Rconfig.h").read_bytes()).hexdigest() != target_config:
    raise SystemExit("Expected webR v0.6.1's target Rconfig.h.")
version = (include / "Rversion.h").read_text()
if not (re.search(r'#define\s+R_MAJOR\s+"4"', version) and re.search(r'#define\s+R_MINOR\s+"6\.0"', version)):
    raise SystemExit("Expected webR 4.6.0 headers.")
emcc_version = subprocess.check_output([args.emcc, "--version"], text=True)
if not re.search(r"\b5\.0\.7\b", emcc_version):
    raise SystemExit("Expected Emscripten 5.0.7.")
repo = args.repository.resolve()
revision = subprocess.check_output(["git", "-C", repo, "rev-parse", "--verify", args.revision + "^{commit}"], text=True).strip()
source_tree = subprocess.check_output(["git", "-C", repo, "rev-parse", revision + ":src"], text=True).strip()
output = args.output.resolve()
output.parent.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix="webr-languageserver-") as work:
    stage = Path(work)
    archive = subprocess.check_output(["git", "-C", repo, "archive", "--format=tar", revision, "src"])
    subprocess.run(["tar", "-xf", "-"], cwd=stage, input=archive, check=True)
    makefile = stage / "wasm.mk"
    makefile.write_text("""CC = $(EMCC)
C_VISIBILITY = -fvisibility=hidden
SHLIB = languageserver.so
include Makevars
WASM_FLAGS = -Oz -fPIC -fwasm-exceptions -sSUPPORT_LONGJMP=wasm
OBJECTS = $(patsubst %.c,%.o,$(sort $(wildcard *.c)))
$(SHLIB): $(OBJECTS)
\t"$(CC)" $(WASM_FLAGS) -shared -sSIDE_MODULE=1 $(OBJECTS) -o $@
%.o: %.c
\t"$(CC)" -std=gnu23 $(WASM_FLAGS) -I"$(WEBR_INCLUDE)" $(PKG_CPPFLAGS) $(PKG_CFLAGS) -c $< -o $@
""")
    env = dict(os.environ, EMCC=args.emcc, WEBR_INCLUDE=str(include))
    subprocess.run(["make", "-f", str(makefile), "-j4", "all"], cwd=stage / "src", env=env, check=True)
    data = (stage / "src/languageserver.so").read_bytes()
    if not data.startswith(b"\x00asm") or os.fsencode(stage) in data:
        raise SystemExit("Unexpected Wasm side module output.")
    output.write_bytes(data)
output.with_suffix(".src-tree").write_text(source_tree + "\n")
