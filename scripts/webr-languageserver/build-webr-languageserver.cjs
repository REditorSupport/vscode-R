/** Assemble an installed languageserver package using the target R interpreter. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const [repository, requested, nativeLibrary, dist, manifest, cache, target] = process.argv.slice(2);
if (!target) {
    throw new Error('Expected repository, revision, Wasm .so, webR dist, packages.json, cache and output directory.');
}
const output = path.resolve(target);
const { WebR } = require(path.resolve(dist, 'webr.cjs'));
const packages = JSON.parse(fs.readFileSync(manifest, 'utf8'));

function git(...args) {
    return execFileSync('git', ['-C', repository, ...args], { maxBuffer: 64 * 1024 * 1024 });
}

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function verifiedDependency(asset) {
    const filename = path.join(cache, asset.sha256);
    let archive;
    try {
        archive = fs.readFileSync(filename);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
    if (archive) {
        if (sha256(archive) !== asset.sha256) {
            throw new Error('Invalid cached dependency checksum for ' + asset.name);
        }
        return archive;
    }
    const response = await fetch(asset.url);
    if (!response.ok) {
        throw new Error(`Cannot download ${asset.name}: HTTP ${response.status}`);
    }
    archive = Buffer.from(await response.arrayBuffer());
    if (sha256(archive) !== asset.sha256) {
        throw new Error('Invalid downloaded dependency checksum for ' + asset.name);
    }
    fs.mkdirSync(cache, { recursive: true });
    const temporary = filename + '.' + crypto.randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temporary, archive);
        fs.renameSync(temporary, filename);
    } finally {
        fs.rmSync(temporary, { force: true });
    }
    return archive;
}

async function build() {
    const revision = git('rev-parse', '--verify', requested + '^{commit}').toString().trim();
    const sourceTree = git('rev-parse', revision + ':src').toString().trim();
    const stampPath = path.join(path.dirname(nativeLibrary), path.basename(nativeLibrary, '.so') + '.src-tree');
    if (fs.readFileSync(stampPath, 'utf8').trim() !== sourceTree) {
        throw new Error('Recompile the side module for the requested revision’s src tree.');
    }
    const stamp = new Date(Number(git('show', '-s', '--format=%ct', revision).toString().trim()) * 1000);
    const timestamp = stamp.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
    const r = new WebR({ baseUrl: path.resolve(dist) + '/', interactive: false });
    try {
        await r.init();
        await r.FS.mkdir('/src');
        await r.FS.mkdir('/dependencies');
        for (const asset of packages.filter(pkg => pkg.name !== 'languageserver')) {
            await r.FS.writeFile('/tmp/dep.tgz', await verifiedDependency(asset));
            await r.evalRVoid('utils::untar("/tmp/dep.tgz", exdir="/dependencies", tar="internal")');
        }
        const source = git('archive', '--format=tar', '--prefix=languageserver/', revision,
            'DESCRIPTION', 'NAMESPACE', 'LICENSE', 'NEWS.md', 'README.md', 'R', 'man', 'inst', 'src');
        await r.FS.writeFile('/tmp/source.tar', source);
        await r.evalRVoid('utils::untar("/tmp/source.tar", exdir="/src", tar="internal")');
        await r.FS.writeFile('/tmp/languageserver.so', fs.readFileSync(nativeLibrary));
        await r.FS.writeFile('/tmp/install.R', fs.readFileSync(path.join(__dirname, 'install-webr-languageserver.R')));
        await r.evalRVoid('assign("revision", expected, .GlobalEnv); assign("timestamp", stamp, .GlobalEnv); source("/tmp/install.R")',
            { env: { expected: revision, stamp: timestamp } });
        fs.mkdirSync(output, { recursive: true });
        const tar = path.join(output, 'installed.tar');
        const targetArchive = path.join(output, 'languageserver.tgz');
        fs.writeFileSync(tar, Buffer.from(await r.FS.readFile('/tmp/installed.tar')));
        execFileSync('python3', [path.join(__dirname, 'index-webr-languageserver.py'), tar, targetArchive]);
        const binary = fs.readFileSync(targetArchive);
        console.log(revision, sourceTree, binary.length, sha256(binary));
    } finally {
        r.close();
    }
}
build().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
