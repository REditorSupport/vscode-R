// Build a private copy of jdv's registry-free handle API for the Interactive worker.
// The upstream source and its matching R-universe Wasm library are both pinned.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { WebR } = require('webr');

async function archive(file, url, sha256) {
    let bytes;
    if (file) {
        bytes = fs.readFileSync(file);
    } else {
        const response = await fetch(url);
        if (!response.ok) throw new Error('Failed to fetch ' + url);
        bytes = new Uint8Array(await response.arrayBuffer());
    }
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new Error('Unexpected checksum for ' + url);
    }
    return bytes;
}

async function main() {
    const source = await archive(process.argv[2], 'https://cran.r-project.org/src/contrib/Archive/jdv/jdv_0.1.1.tar.gz',
        '602699698c7ec00dab7360c28a873c241f6a6213bc34a685be237b9d6ad1c8ff');
    const binaryDigest = '354732b5633cc70fa053c1ad38d331b8cd3e48daee1326de998c70544fad8ccb';
    const binary = await archive(process.argv[3], 'https://r2.ropensci.org/' + binaryDigest, binaryDigest);
    const worker = new WebR({baseUrl: path.dirname(require.resolve('webr')) + '/'});
    try {
        await worker.init();
        await worker.FS.writeFile('/tmp/source.tar.gz', source);
        await worker.FS.writeFile('/tmp/binary.tgz', binary);
        await worker.evalRVoid(fs.readFileSync(path.join(__dirname, 'webr-viewer-jdv.R'), 'utf8'));
        const packed = await worker.FS.readFile('/tmp/viewer.tar');
        fs.writeFileSync(path.join(__dirname, '../src/webr/resources/viewer-jdv.tgz'), gzipSync(packed, {level: 9}));
    } finally {
        worker.close();
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
