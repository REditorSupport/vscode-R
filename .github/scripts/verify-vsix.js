const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');

// Reuse vsce's ZIP dependency without relying on its private API. Resolve it in
// vsce's context because pnpm does not expose transitive dependencies at root.
const { open } = createRequire(require.resolve('@vscode/vsce/package.json'))('yauzl');

function readDescription(vsixFile) {
    return new Promise((resolve, reject) => {
        open(vsixFile, { lazyEntries: true }, (error, zip) => {
            if (error) {
                reject(error);
                return;
            }
            let description;
            const fail = error => {
                zip.close();
                reject(error);
            };
            zip.on('error', fail);
            zip.on('end', () => {
                if (description === undefined) {
                    reject(new Error('VSIX is missing extension/dist/resources/sess/DESCRIPTION'));
                } else {
                    resolve(description);
                }
            });
            zip.on('entry', entry => {
                if (entry.fileName.endsWith('/languageserver.tgz')) {
                    fail(new Error('The VSIX must not bundle languageserver.tgz'));
                    return;
                }
                if (entry.fileName !== 'extension/dist/resources/sess/DESCRIPTION') {
                    zip.readEntry();
                    return;
                }
                if (description !== undefined) {
                    fail(new Error('VSIX contains multiple sess DESCRIPTION files'));
                    return;
                }
                zip.openReadStream(entry, (error, stream) => {
                    if (error) {
                        fail(error);
                        return;
                    }
                    const chunks = [];
                    stream.on('data', chunk => chunks.push(chunk));
                    stream.on('error', fail);
                    stream.on('end', () => {
                        description = Buffer.concat(chunks).toString('utf8');
                        zip.readEntry();
                    });
                });
            });
            zip.readEntry();
        });
    });
}

async function verifyWebRPin(packages, download) {
    const servers = packages.filter(asset => asset.name === 'languageserver');
    assert.equal(servers.length, 1, 'Expected one webR languageserver package');
    const { sourceRevision, sha256, url } = servers[0];
    assert.match(sourceRevision, /^[a-f0-9]{40}$/);
    assert.match(sha256, /^[a-f0-9]{64}$/);
    assert.equal(url, `https://reditorsupport.github.io/languageserver/webr/${sha256}.tgz`, 'Invalid webR archive URL');
    if (download) {
        const response = await download(url, {
            headers: { Origin: 'https://vscode.dev' },
            signal: AbortSignal.timeout(30000),
            redirect: 'error'
        });
        assert.equal(response.status, 200, `HTTP ${response.status} from ${url}`);
        assert.equal(response.headers.get('access-control-allow-origin'), '*', 'The webR archive needs CORS');
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, `Invalid checksum for ${url}`);
    }
}

async function verifyVsix(vsixFile, cwd = path.join(__dirname, '..', '..')) {
    assert.ok(vsixFile, 'Pass a VSIX path or set VSIX_FILE');
    const tree = execFileSync('git', ['rev-parse', 'HEAD:sess'], { cwd, encoding: 'utf8' }).trim();
    const description = await readDescription(vsixFile);
    const revisions = [...description.matchAll(/^Config\/vscode-R\/source-revision:[ \t]*(\S+)[ \t]*\r?$/gm)];
    assert.equal(revisions.length, 1, 'Packaged sess must have exactly one source revision');
    assert.equal(revisions[0][1], `git-tree:${tree}`, 'Packaged sess source must match this checkout');
    assert.ok(!description.includes('@VSCODE_R_SESS_SOURCE_REVISION@'), 'Unexpanded sess source revision');
}

module.exports = { verifyVsix, verifyWebRPin };
if (require.main === module) {
    const args = process.argv.slice(2);
    const file = args.find(arg => arg !== '--live') || process.env.VSIX_FILE;
    const packages = require('../../src/webr/packages.json');
    Promise.all([verifyVsix(file), verifyWebRPin(packages, args.includes('--live') ? fetch : undefined)]).then(() => {
        console.log('Verified the packaged sess revision and webR languageserver pin');
    }).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
