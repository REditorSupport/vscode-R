import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installSessRuntime } from '../../interactive/backends/sessPreparation';

suite('Interactive sess installer repositories', function () {
    this.timeout(60000);
    const changed = [
        'R_PROFILE',
        'R_PROFILE_USER',
        'R_ENVIRON_USER',
        'HOME',
        'R_USER',
        'VSCODE_R_SESS_REPO',
        'R_DEFAULT_PACKAGES',
        'R_REPOSITORIES',
    ];
    const previousDirectory = process.cwd();
    const previous = new Map(changed.map((name) => [name, process.env[name]]));
    let root: string;
    let extension: string;
    let siteProfile: string;
    let home: string;

    setup(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r-sess-repositories-')));
        extension = path.join(root, 'extension');
        const sess = path.join(extension, 'dist', 'resources', 'sess');
        fs.mkdirSync(path.join(sess, 'R'), { recursive: true });
        fs.writeFileSync(
            path.join(sess, 'DESCRIPTION'),
            `Package: sess\nVersion: 1.0.0\nImports: sessmissingfixture\nConfig/vscode-R/source-revision: git-tree:${'a'.repeat(40)}\n`,
        );
        fs.writeFileSync(path.join(sess, 'NAMESPACE'), '');
        fs.cpSync(path.join(previousDirectory, 'R'), path.join(extension, 'R'), {
            recursive: true,
        });
        // Report what the installer would use instead of downloading anything.
        fs.appendFileSync(
            path.join(extension, 'R', 'sess-package-install.R'),
            `
sess_install_dependencies <- function(packages, library, repos) {
    cat(paste0("repository ", names(repos), "=", repos, "\\n"), sep = "")
    cat("agent ", getOption("HTTPUserAgent"), "\\n", sep = "")
    # R cuts long warnings, and output can stop anywhere, here within the credentials.
    cat("cannot open URL https://user:secret [... truncated]\\n")
    cat("cannot open URL https://user:secret\\n")
    stop("reported repositories")
}
`,
        );
        siteProfile = path.join(root, 'Rprofile.site');
        fs.writeFileSync(
            siteProfile,
            'options(repos = c(P3M = "https://user:secret@p.invalid/cran", CRAN = "https://c.invalid/cran"))\n',
        );
        home = path.join(root, 'home');
        const project = path.join(root, 'project');
        fs.mkdirSync(home);
        fs.mkdirSync(project);
        fs.writeFileSync(
            path.join(home, '.Rprofile'),
            'options(HTTPUserAgent = "user-profile-agent")\n',
        );
        fs.writeFileSync(
            path.join(project, '.Rprofile'),
            'options(repos = c(project = "https://project.invalid"))\n',
        );
        delete process.env.R_PROFILE_USER;
        delete process.env.R_ENVIRON_USER;
        delete process.env.VSCODE_R_SESS_REPO;
        delete process.env.R_DEFAULT_PACKAGES;
        delete process.env.R_REPOSITORIES;
        Object.assign(process.env, { R_PROFILE: siteProfile, HOME: home, R_USER: home });
        process.chdir(project);
    });
    teardown(() => {
        process.chdir(previousDirectory);
        for (const [name, value] of previous) {
            if (value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    async function report(): Promise<string> {
        let output = '';
        await assert.rejects(
            installSessRuntime(extension, path.join(root, 'registry'), 'R', (text) => {
                output += text;
            }),
            /Could not install the private sess runtime/,
        );
        return output;
    }
    const reported = (output: string): string[] =>
        output.split('\n').filter((line) => /^(repository|agent) /.test(line));

    test('uses the site and user startup files but not the project', async () => {
        const output = await report();
        assert.deepStrictEqual(reported(output), [
            'repository P3M=https://***@p.invalid/cran',
            'repository CRAN=https://c.invalid/cran',
            'agent user-profile-agent',
        ]);
        assert.ok(!output.includes('secret'));
    });

    test('uses the default mirror of the user when R starts without its default packages', async () => {
        // utils sets the default repositories when it loads, which it does not do at this startup.
        fs.writeFileSync(path.join(home, '.Renviron'), 'R_DEFAULT_PACKAGES=NULL\n');
        fs.writeFileSync(siteProfile, '');
        fs.mkdirSync(path.join(home, '.R'));
        fs.writeFileSync(
            path.join(home, '.R', 'repositories'),
            'menu_name\tURL\tdefault\tsource\twin.binary\tmac.binary\n' +
                'CRAN\tCRAN\thttps://mirror.invalid/cran\tTRUE\tTRUE\tTRUE\tTRUE\n',
        );
        const expected = [
            'repository CRAN=https://mirror.invalid/cran',
            'agent user-profile-agent',
        ];
        assert.deepStrictEqual(reported(await report()), expected);
        // Unlike .Renviron, the environment of the extension host also reaches the installer.
        process.env.R_DEFAULT_PACKAGES = 'NULL';
        assert.deepStrictEqual(reported(await report()), expected);
    });

    test('an explicit repository takes precedence', async () => {
        process.env.VSCODE_R_SESS_REPO = 'https://explicit.invalid/cran';
        assert.deepStrictEqual(reported(await report()), [
            'repository =https://explicit.invalid/cran',
            'agent user-profile-agent',
        ]);
    });

    test('continues with the defaults of R when a startup file fails', async () => {
        fs.appendFileSync(siteProfile, 'stop("broken startup file")\n');
        const output = await report();
        assert.match(output, /Continuing without the startup options/);
        assert.match(output, /^repository /m);
        assert.doesNotMatch(output, /p\.invalid/);
    });
});
