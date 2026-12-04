"""Build a deterministic webR-indexed tarball from the installed R package."""
import gzip
import io
import json
from pathlib import Path
import sys
import struct
import tarfile

source, target = map(Path, sys.argv[1:])
data = io.BytesIO()
entries = []
with tarfile.open(source, "r:") as source_tar, tarfile.open(fileobj=data, mode="w", format=tarfile.USTAR_FORMAT) as bundle:
    for original in sorted(source_tar.getmembers(), key=lambda member: member.name):
        if not original.isfile():
            continue
        member = tarfile.TarInfo(original.name)
        member.size = original.size
        member.mode = 0o755 if "/libs/" in original.name else 0o644
        start = bundle.offset + tarfile.BLOCKSIZE
        bundle.addfile(member, source_tar.extractfile(original))
        entries.append({"filename": "/" + original.name.split("/", 1)[1], "start": start, "end": start + original.size})
    index = json.dumps({"files": entries, "gzip": True, "remote_package_size": bundle.offset + 2 * tarfile.BLOCKSIZE}, separators=(",", ":")).encode()
    index_block = bundle.offset // tarfile.BLOCKSIZE + 1
    meta = tarfile.TarInfo(".vfs-index.json")
    meta.size = len(index)
    bundle.addfile(meta, io.BytesIO(index))
    end = bundle.offset
with target.open("wb") as stream, gzip.GzipFile(filename="", fileobj=stream, mode="wb", mtime=0) as archive:
    archive.write(data.getbuffer()[:end])
    archive.write(bytes(2 * tarfile.BLOCKSIZE))
    archive.write(b"webR" + bytes(4) + struct.pack(">II", index_block, len(index)))
