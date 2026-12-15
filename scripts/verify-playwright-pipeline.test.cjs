const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, relative } = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { buildConfig, selections } = require('./harness-diagnostic-config.cjs');

test('Harness package engine and nvmrc require the same exact Node runtime', () => {
  const expected = readFileSync('.nvmrc', 'utf8').trim();
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(expected, '24.22.3');
  assert.equal(pkg.engines.node, expected);
});

test('ESLint excludes generated Harness candidate artifacts', () => {
  const config = readFileSync('eslint.config.mjs', 'utf8');
  assert.match(config, /"functional-output"/);
});

test('standalone image creates clean source-bound Git metadata without copying the host repository', () => {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  assert.match(readFileSync('.dockerignore', 'utf8'), /^\.git$/m);
  assert.match(dockerfile, /apt-get install[^\n]*python3[\s\\\n]+git/);
  const copySource = dockerfile.indexOf('COPY . .');
  const initialiseGit = dockerfile.indexOf('RUN git init --quiet');
  assert.ok(copySource >= 0 && initialiseGit > copySource);
  assert.match(dockerfile.slice(initialiseGit), /git add --force \.yarn\/patches/);

  const directory = mkdtempSync(join(tmpdir(), 'harness-image-git-'));
  try {
    mkdirSync(join(directory, '.yarn/patches'), { recursive: true });
    mkdirSync(join(directory, '.harness-build-self-check'));
    writeFileSync(join(directory, '.gitignore'), '.harness-build-self-check/\n.yarn/patches/\n');
    writeFileSync(join(directory, 'package.json'), '{}\n');
    writeFileSync(join(directory, '.yarn/patches/report.patch'), 'synthetic patch\n');
    writeFileSync(join(directory, '.harness-build-self-check/private.json'), 'synthetic private receipt\n');

    const git = (args) => spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
    assert.equal(git(['init', '--quiet']).status, 0);
    assert.equal(git(['add', '--all']).status, 0);
    assert.equal(git(['add', '--force', '.yarn/patches']).status, 0);
    assert.equal(git(['-c', 'user.name=HMCTS E2E image', '-c', 'user.email=hmcts-e2e-image@localhost',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--message=Record standalone E2E image source']).status, 0);

    assert.match(git(['rev-parse', 'HEAD']).stdout.trim(), /^[a-f0-9]{40}$/);
    assert.equal(git(['status', '--porcelain']).stdout, '');
    assert.equal(git(['ls-files', '--', '.harness-build-self-check']).stdout, '');
    assert.equal(git(['ls-files', '--', '.yarn/patches/report.patch']).stdout.trim(), '.yarn/patches/report.patch');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Docker context excludes Git-ignored reports, logs, plans, and audit outputs', () => {
  const dockerignore = readFileSync('.dockerignore', 'utf8').split(/\r?\n/);
  for (const entry of [
    '.DS_Store', '.pnp.*', '.yarn/build-state.yml', '.yarn/plugins',
    '.yarn/releases', '.yarn/sdks', 'playwright-junit.xml',
    'coverage', 'reports', 'docs', '*.log', '**/*.log', 'framework_plan.md',
    'execplan-ui-idle-waits.md', 'execplan-ui-tests-porting.md',
    'securebydesign-ui-tests-porting.md', 'PLAN.md', 'RESULT.md', 'TODO.md',
    '.yarn_dependencies_installed', 'security.sh', 'version', 'prettyPrintAudit.sh',
    'transform-v4-to-v3-audit.cjs', 'yarn-audit-*', 'sorted-yarn-audit-*',
    'unneeded_suppressions', 'new_vulnerabilities', 'active_suppressions',
    '.playwright-cli', '.worktrees',
  ]) assert.ok(dockerignore.includes(entry), `Docker context must exclude ${entry}`);
});

test('the Build lint command requires Harness support checks and preserves their failure before downstream checks', () => {
  const lint = JSON.parse(readFileSync('package.json', 'utf8')).scripts.lint;
  const directory = mkdtempSync(join(tmpdir(), 'harness-build-lint-'));
  const callsFile = join(directory, 'calls');
  try {
    writeFileSync(join(directory, 'yarn'), `#!/bin/sh
      printf 'yarn:%s\\n' "$*" >> "$CALLS_FILE"
      if [ "$1" = 'harness:unit' ]; then exit "$HARNESS_UNIT_EXIT"; fi
      exit 0
    `, { mode: 0o755 });
    writeFileSync(join(directory, 'node'), `#!/bin/sh
      printf 'node:%s\\n' "$*" >> "$CALLS_FILE"
      exit 0
    `, { mode: 0o755 });
    const execute = (exitCode) => spawnSync('/bin/sh', ['-c', lint], {
      cwd: directory, encoding: 'utf8',
      env: { PATH: directory, CALLS_FILE: callsFile, HARNESS_UNIT_EXIT: String(exitCode) }
    });
    const failure = execute(23);
    assert.equal(failure.status, 23, failure.stderr);
    assert.deepEqual(readFileSync(callsFile, 'utf8').trim().split('\n'), ['yarn:harness:unit'],
      'no pipeline, TypeScript or ESLint check may run after the Harness support failure');

    rmSync(callsFile);
    const success = execute(0);
    assert.equal(success.status, 0, success.stderr);
    const calls = readFileSync(callsFile, 'utf8').trim().split('\n');
    assert.deepEqual(calls,['yarn:harness:unit','yarn:tsc -p tsconfig.json','node:./node_modules/eslint/bin/eslint.js .'],
      'units run once; downstream TypeScript and ESLint each remain consequential');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});


for (const pipeline of ['Jenkinsfile_CNP', 'Jenkinsfile_nightly']) {
  test(`${pipeline}: actual supporting-check shell pins tools and stops at every setup or check failure`, () => {
    const source = readFileSync(pipeline, 'utf8');
    const shell = source.match(/sh (?:'''([\s\S]*?)'''|'(corepack yarn[^']+)')/);
    const command = shell[1] ?? shell[2];
    const directory = mkdtempSync(join(tmpdir(), 'harness-pipeline-'));
    try {
      mkdirSync(join(directory, 'scripts'));
      mkdirSync(join(directory, 'node_modules/@playwright/test'), { recursive: true });
      writeFileSync(join(directory, '.nvmrc'), '24.22.3\n');
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ packageManager: 'yarn@4.18.1' }));
      writeFileSync(join(directory, 'scripts/verify-playwright-browsers.cjs'), readFileSync('scripts/verify-playwright-browsers.cjs'));
      writeFileSync(join(directory, 'node_modules/@playwright/test/index.js'), `exports.chromium={executablePath:()=>process.env.MISSING_BROWSER==='1'?'/missing/browser':process.execPath,launch:async()=>({close:async()=>{}})};`);
      const calls = join(directory, 'calls');
      const bootstrap = join(directory, 'bootstrap.sh');
      const fakeNvm = join(directory, 'nvm.sh');
      const actualScript = join(directory, 'supporting-checks.sh');
      writeFileSync(actualScript, command);
      // Shadow tools even before sourcing: a missing activation must never reach ambient HOME/.local/bin.
      writeFileSync(bootstrap, `node() { return 97; }
corepack() { return 97; }
nvm() { return 97; }
source() {
  [[ "$#" == 1 && "$1" == /opt/nvm/nvm.sh ]] || return 96
  builtin source "$FAKE_NVM"
}
`);
      writeFileSync(fakeNvm, `printf '%s\\n' 'nvm:source' >> "$CALLS_FILE"
[[ "$NVM_DIR" == /home/jenkinsssh/.nvm ]] || return 96
[[ "$FAIL_COMMAND" != source ]] || return 23
nvm() {
  printf 'nvm:%s\\n' "$*" >> "$CALLS_FILE"
  [[ "$*" == install || "$*" == use ]] || return 96
  [[ "$*" != install || "$FAIL_COMMAND" != install ]] || return 23
  [[ "$*" != use || "$FAIL_COMMAND" != use ]] || return 23
}
node() {
  if [[ "$1" == -e ]]; then
    printf '%s\\n' 'node:version' >> "$CALLS_FILE"
    [[ "$FAIL_COMMAND" != node-exit ]] || return 23
    "$REAL_NODE" -e 'Object.defineProperty(process.versions, "node", { value: process.env.FAKE_NODE_VERSION }); eval(process.argv[1]);' "$2"
  elif [[ "$1" == -p ]]; then
    printf '%s\\n' 'node:package-manager' >> "$CALLS_FILE"
    [[ "$FAIL_COMMAND" != package-manager ]] || return 23
    "$REAL_NODE" "$@"
  elif [[ "$1" == scripts/observe-harness-worker.mjs ]]; then
    [[ "$#" == 1 ]] || return 96
    printf '%s\\n' 'worker:observe' >> "$CALLS_FILE"
    [[ "$FAIL_COMMAND" != worker ]] || return 23
  elif [[ "$1" == scripts/manage-harness-public-reports.cjs ]]; then
    [[ "$#" == 2 && "$2" == --validate ]] || return 96
    printf '%s\\n' 'report:validate' >> "$CALLS_FILE"
    [[ "$FAIL_COMMAND" != validate ]] || return 23
      elif [[ "$1" == scripts/run-harness-jenkins-assurance.mjs ]]; then
        [[ "$#" == 2 && "$2" == --require-build-self-checks ]] || return 96
        printf '%s\n' 'native-assurance:run' >> "$CALLS_FILE"
        [[ "$FAIL_COMMAND" != native-assurance ]] || return 23
  else
    [[ "$*" == 'scripts/verify-playwright-browsers.cjs chromium' ]] || return 96
    printf '%s\\n' 'browser:preflight' >> "$CALLS_FILE"
    [[ "$PATH" == "$HOME/.local/bin:"* ]] || return 96
    "$REAL_NODE" "$@"
  fi
}
corepack() {
  printf 'corepack:%s\\n' "$*" >> "$CALLS_FILE"
  [[ "$1" == yarn ]] || return 96
  [[ "$FAIL_COMMAND" != "$2" ]] || return 23
  if [[ "$2" == --version ]]; then printf '%s\\n' "$FAKE_YARN_VERSION"; fi
}
`);
      const expectedCalls = [
        'nvm:source', 'nvm:install', 'nvm:use', 'node:version', 'node:package-manager', 'corepack:yarn --version',
        'native-assurance:run', 'report:validate'
      ];
      const cases = [
        { fail: 'source', status: 23, through: 1 },
        { fail: 'install', status: 23, through: 2 },
        { fail: 'use', status: 23, through: 3 },
        { fail: 'node-exit', status: 23, through: 4 },
        { fail: 'node-version', status: 1, through: 4 },
        { fail: 'package-manager', status: 23, through: 5 },
        { fail: '--version', status: 23, through: 6 },
        { fail: 'yarn-version', status: 1, through: 6 },
        { fail: 'native-assurance', status: 23, through: 7 },
        { fail: 'validate', status: 23, through: 8 },
        { fail: '', status: 0, through: 8 }
      ];
      for (const { fail, status, through } of cases) {
        rmSync(calls, { force: true });
        const result = spawnSync('/bin/bash', ['-c', 'builtin source "$1"; builtin source "$2"', 'harness-shell-test', bootstrap, actualScript], {
          cwd: directory, encoding: 'utf8',
          env: {
            PATH: directory, HOME: process.env.HOME, FAKE_NVM: fakeNvm,
            REAL_NODE: process.execPath, CALLS_FILE: calls, FAIL_COMMAND: fail,
            FAKE_NODE_VERSION: fail === 'node-version' ? '22.0.0' : '24.22.3',
            FAKE_YARN_VERSION: fail === 'yarn-version' ? '1.22.0' : '4.18.1',
            MISSING_BROWSER: fail === 'browser' ? '1' : '0'
          }
        });
        assert.equal(result.status, status, `${fail || 'success'}: ${result.stderr}`);
        const invoked = readFileSync(calls, 'utf8').trim().split('\n');
        assert.deepEqual(invoked, expectedCalls.slice(0, through), fail || 'success');
      }
      assert.match(command, /export CI=true/, 'both reporter selections must be explicit in Jenkins');
      assert.match(command, /nvm install\s+nvm use/, 'the exact .nvmrc runtime must be installed when missing');
      assert.ok(command.startsWith('#!/usr/bin/env bash\n'), 'Jenkins must see the Bash shebang at the first script character');
      assert.equal(spawnSync('/bin/bash', ['-n'], { input: command, encoding: 'utf8' }).status, 0);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  test(`${pipeline}: preparation owner includes browser preflight before native child`, () => {
    const source = readFileSync(pipeline, 'utf8');
    const owner = readFileSync('scripts/run-harness-jenkins-assurance.mjs','utf8');
    const browserCheck = owner.indexOf("['scripts/verify-playwright-browsers.cjs','chromium']");
    const assurance = source.indexOf('node scripts/run-harness-jenkins-assurance.mjs');
    const validation = source.indexOf('scripts/manage-harness-public-reports.cjs --validate');
    assert.ok(assurance >= 0 && validation > assurance);
    assert.ok(owner.indexOf('const snapshotAssuranceTiming = createPreparationTimingSnapshot()') < browserCheck && browserCheck < owner.indexOf('const result = await runTimedAssuranceChild'));
    assert.doesNotMatch(source, /corepack yarn test:setup:playwright-install-chromium|node scripts\/observe-harness-worker\.mjs\n/);
    assert.doesNotMatch(source, /corepack yarn harness:ci/,
      'the combined run must execute diagnostics once, after native evidence');
    assert.doesNotMatch(source, /corepack yarn harness:(?:candidate|assurance)/,
      'native execution must use the guarded job-local orchestration entry point');
  });

  test(`${pipeline}: only validated summaries and scoped reports can be published; failure reporting survives Odhín rejection`, () => {
    const source = readFileSync(pipeline, 'utf8');
    const archived = [...source.matchAll(/archiveArtifacts[^\n]*artifacts:\s*'([^']+)'/g)].map((match) => match[1]);
    assert.deepEqual(archived, [
      'functional-output/tests/harness/public/release-assurance-summary.json',
      'functional-output/tests/harness/public/native-ci-capabilities.json',
      'functional-output/tests/harness/public/native-stage-timings.json',
      'functional-output/tests/harness/public/odhin/index.html',
      'functional-output/tests/harness/public/failure/failure.json,functional-output/tests/harness/public/failure/index.html'
    ]);
    assert.ok(source.indexOf('try {') < source.indexOf('manage-harness-public-reports.cjs --reset'));
    assert.ok(source.indexOf('manage-harness-failure-report.mjs --reset') < source.indexOf('manage-harness-public-reports.cjs --reset'));
    assert.ok(source.indexOf('observe-harness-worker.mjs --reset') < source.indexOf("sh '''"));
    const workerValidation = source.indexOf('observe-harness-worker.mjs --validate', source.indexOf('finally {'));
    const workerArchive = source.indexOf("artifacts: 'functional-output/tests/harness/public/native-ci-capabilities.json'");
    assert.ok(workerValidation >= 0 && workerValidation < workerArchive);
    const timingValidation = source.indexOf('manage-harness-public-reports.cjs --validate-stage-timings', source.indexOf('finally {'));
    const timingArchive = source.indexOf("artifacts: 'functional-output/tests/harness/public/native-stage-timings.json'");
    assert.ok(timingValidation >= 0 && timingValidation < timingArchive);
    assert.doesNotMatch(source, /harness:assurance|harness:candidate/);
    const validation = source.indexOf('manage-harness-public-reports.cjs --validate', source.indexOf('finally {'));
    const publication = source.indexOf("reportDir: 'functional-output/tests/harness/public/odhin'");
    assert.ok(validation >= 0 && validation < publication);
    assert.ok(source.includes("fileExists('functional-output/tests/harness/public/odhin/index.html')"));
    assert.equal((source.match(/publishHTML\(/g) ?? []).length, 2);
    assert.equal((source.match(/includes: 'index.html'/g) ?? []).length, 1);
    assert.equal((source.match(/allowMissing: false/g) ?? []).length, 2);
    const failurePublication = source.indexOf("reportName: 'Harness failure investigation'");
    const failureFinally = source.lastIndexOf('finally {',failurePublication);
    const failureEnsure = source.indexOf('manage-harness-failure-report.mjs --ensure',failureFinally);
    const failureValidation = source.indexOf('manage-harness-failure-report.mjs --validate',failureFinally);
    assert.ok(failureFinally > publication && failureEnsure > failureFinally && failureValidation > failureEnsure && failurePublication > failureValidation);
    assert.match(source.slice(failureFinally,failurePublication),/if \(harnessFailed \|\| !publicationComplete\)/);
    assert.ok(source.indexOf('publicationComplete = true') > publication);
    assert.ok(source.indexOf('publicationComplete = true') < failureFinally);
    assert.match(source.slice(failureFinally,failurePublication),/--ensure functional-output\/tests\/harness\/public\/failure reporting/);
    assert.ok(source.indexOf('harnessFailed = false') > source.indexOf('node scripts/run-harness-jenkins-assurance.mjs'));
    assert.doesNotMatch(source, /odhin-support|odhin-model|yarn harness:support|yarn harness:diagnostic:ci/);
    assert.doesNotMatch(source, /loadVaultSecrets|junit\(|unstable\(|catch\s*\(|test:(?:api|ui|integration|crossbrowser)/);
    assert.ok(source.indexOf('--validate-public-summary') < source.indexOf('archiveArtifacts'));
    assert.match(source, /finally\s*\{/);
    assert.doesNotMatch(source, /sh 'node scripts\//, 'report management must reactivate the pinned toolchain');
    assert.match(source, /no full release approval/);
    const directory = mkdtempSync(join(tmpdir(), 'harness-publication-'));
    try {
      const file = join(directory, 'summary.json');
      const valid = { schemaVersion: 1, kind: 'pilot-evidence-summary', status: 'BLOCKED', releaseApproval: false,
        receiptAvailable: false, reasonCodes: [] };
      // Use the real summary writer to create its current allowlisted shape.
      const create = spawnSync(process.execPath, ['--input-type=module', '-e', `import { writePublicSummary } from ${JSON.stringify(require('node:url').pathToFileURL(resolve('scripts/lib/exui-evidence-io.mjs')).href)}; writePublicSummary(${JSON.stringify(file)}, { status:'BLOCKED',exitCode:2,reasons:[] });`], { encoding: 'utf8' });
      assert.equal(create.status, 0, create.stderr);
      const validate = () => spawnSync(process.execPath, [resolve('scripts/write-exui-release-assurance-summary.mjs'), '--validate-public-summary', file], { encoding: 'utf8' });
      assert.equal(validate().status, 0);
      writeFileSync(file, JSON.stringify({ ...valid, credential: 'synthetic-publication-secret' }));
      const rejected = validate();
      assert.notEqual(rejected.status, 0);
      assert.doesNotMatch(rejected.stdout + rejected.stderr, /synthetic-publication-secret/);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}

test('Jenkins native assurance builds exact webapp master in a private, script-disabled job', async () => {
  const source = readFileSync('scripts/run-harness-jenkins-assurance.mjs', 'utf8');
  assert.match(source, /hmcts\/rpx-xui-webapp\.git/);
  const { nativeRuntimeImages, nativeBrowserDonor } = await import('./lib/exui-native-containers.mjs');
  assert.equal(nativeRuntimeImages('linux/arm64').browser.reference,
    'mcr.microsoft.com/playwright@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f');
  assert.equal(nativeRuntimeImages('linux/amd64').browser.reference,
    'mcr.microsoft.com/playwright@sha256:ee15712262f017b8157421b212b12099146645f44b1bc5c0514cbbe6a229b1d0');
  for (const platform of ['linux/arm64', 'linux/amd64'])
    assert.notEqual(nativeBrowserDonor(platform).reference, nativeRuntimeImages(platform).browser.reference);
  assert.match(source, /const native = \{ \.\.\.nativeRuntimeImages\(platform\), browserDonor: nativeBrowserDonor\(platform\) \}/);
  assert.match(source, /const donor = nativeBrowserDonor\(platform\)/);
  assert.match(source, /assertNativeRuntimeImage\(inspected\[0\], donor, platform\)/);
  assert.match(source, /"\/bin\/sh",\s*donor\.reference,/);
  assert.match(source, /cp -a --no-preserve=ownership \/ms-playwright\/\. \/browser\//);
  assert.doesNotMatch(source, /chromium\.executablePath/);
  assert.match(source, /"--branch", "master"/);
  assert.match(source, /rev-parse", "HEAD"/);
  assert.match(source, /YARN_ENABLE_NETWORK: "1", YARN_ENABLE_SCRIPTS: "0"/);
  assert.match(source, /"config",\s*"set",\s*"supportedArchitectures",\s*"--json"/);
  assert.match(source, /os: \["linux"\]/);
  assert.match(source, /cpu: \[platform === "linux\/amd64" \? "x64" : "arm64"\]/);
  assert.match(source, /libc: \["glibc"\]/);
  assert.match(source, /"install", "--immutable", "--mode=skip-build"/);
  assert.match(source, /fs\.writeFileSync\(yarnConfigurationPath, yarnConfiguration/);
  assert.ok(
    source.indexOf('fs.writeFileSync(yarnConfigurationPath, yarnConfiguration') <
      source.indexOf('scripts/prepare-harness-candidate.mjs'),
  );
  assert.match(source, /scripts\/prepare-harness-candidate\.mjs/);
  assert.match(source, /scripts\/run-harness-assurance\.mjs/);
  assert.match(source, /private\/orchestration-error\.json/);
  assert.match(source, /formatNativeFailure/);
  assert.match(source, /process\.umask\(0o077\)/);
  assert.match(source, /mode: 0o600/);
  assert.match(source, /validatePublicSummary\(source\)/);
  assert.match(source, /privateRoot = createPrivateJobDirectory\(\)/);
  assert.match(source, /scripts\/run-harness-local-poc\.mjs/, 'failed native setup retains one diagnostics-only report');
  assert.doesNotMatch(source, /--aat|(?:NPM|NODE_AUTH|IDAM|AAT)_TOKEN/);
});

test('diagnostic boundaries fail closed for undeclared environment/toolkit inputs and cannot select native tests', () => {
  const model = buildConfig({ TEST_URL: 'https://ambient.invalid', TEST_ENV: 'aat' });
  assert.equal(model.use.baseURL, 'http://127.0.0.1:3455');
  assert.equal(model.globalSetup, undefined);
  assert.deepEqual(model.testMatch, selections.model);
  assert.equal(model.retries, 0);
  for (const selection of ['environment']) {
    assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection }), /TEST_URL_AND_TEST_ENV_REQUIRED/);
    assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection, TEST_URL: 'https://user:secret@example.invalid', TEST_ENV: 'aat' }), /HTTP_TARGET_REQUIRED/);
    assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection, TEST_URL: 'https://example.invalid', TEST_ENV: 'aat' }), /IDAM_WEB_URL_REQUIRED/);
    assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection, TEST_URL: 'https://example.invalid', TEST_ENV: 'aat', IDAM_WEB_URL: 'file:///synthetic-idam' }), /HTTP_TARGET_REQUIRED/);
    assert.equal(buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection, TEST_URL: 'https://example.invalid', TEST_ENV: 'aat', IDAM_WEB_URL: 'https://idam.example.invalid' }).use.baseURL, 'https://example.invalid');
  }
  assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: 'environment', TEST_URL: 'http://127.0.0.1:3455', TEST_ENV: 'local', IDAM_WEB_URL: 'http://127.0.0.1:5000', API_AUTH_MODE: 'token' }), /UI_SESSION_AUTH_REQUIRED/);
  for (const selection of ['toolkit']) {
    assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection }), /EXPLICIT_TOOLKIT_ROOT_REQUIRED/);
    assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection, XUI_WEBAPP_ROOT: '/missing-synthetic-toolkit' }), /INSTALLED_TOOLKIT_REQUIRED/);
  }
  for (const selection of ['candidate', 'frontend', 'model-browser', 'toolkit-browser'])
    assert.throws(() => buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection }), /UNKNOWN_HARNESS_DIAGNOSTIC_SELECTION/);
  for (const files of Object.values(selections)) assert.equal(files.some((file) => /harness\/(wa|scope|ccd)\//.test(file)), false);
});

test('bare Playwright discovery selects only the portable models without ambient auth or native inputs', () => {
  const result = spawnSync(process.execPath, [resolve('node_modules/@playwright/test/cli.js'), 'test', '--list', '--reporter=json'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME }
  });
  assert.equal(result.status, 0, result.stderr);
  const files = new Set();
  let count = 0;
  function visit(suite) {
    for (const spec of suite.specs ?? []) { files.add(spec.file); count += 1; }
    for (const child of suite.suites ?? []) visit(child);
  }
  visit(JSON.parse(result.stdout));
  assert.equal(count, 38);
  assert.deepEqual([...files].sort(), [...selections.model].sort());
});

test('mutation and toolkit wrappers opt into the real private diagnostic reporter they advertise', () => {
  for (const [script, selection] of [
    ['run-harness-mutation-proof.mjs', 'model'],
    ['run-harness-ccd-mutation-proof.mjs', 'model'],
    ['run-exui4493-toolkit-demo.mjs', 'toolkit']
  ]) {
    const source = readFileSync(`scripts/${script}`, 'utf8');
    assert.match(source, /EXUI_DIAGNOSTIC_ODHIN:\s*"1"/);
    assert.doesNotMatch(source, /PLAYWRIGHT_REPORTERS|PW_ODHIN_OUTPUT|PW_ODHIN_INDEX/);
    const directory = mkdtempSync(join(tmpdir(), 'toolkit-reporter-contract-'));
    try {
      const pkg = join(directory, 'node_modules/@hmcts/ccd-case-ui-toolkit');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), '{}');
      const config = buildConfig({ EXUI_DIAGNOSTIC_SELECTION: selection, EXUI_DIAGNOSTIC_ODHIN: '1', XUI_WEBAPP_ROOT: directory });
      const reporter = config.reporter.find(([name]) => name.includes('odhin-adaptive'));
      assert.ok(reporter);
      assert.equal(source.match(/const reportOutput = "([^"]+)"/)[1], reporter[1].outputFolder);
      assert.equal(source.match(/const reportIndex = "([^"]+)"/)[1], reporter[1].indexFilename);
      assert.match(source, /no release credit/);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});


test('every remaining API test file is explicitly selected as Harness support or a model', () => {
  const result = spawnSync(process.execPath, [resolve('node_modules/@playwright/test/cli.js'), 'test',
    '--config', 'playwright.harness-support.config.ts', '--list', '--reporter=json'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME }
  });
  assert.equal(result.status, 0, result.stderr);
  const selected = new Set(selections.model);
  const report = JSON.parse(result.stdout);
  function visit(suite) {
    for (const spec of suite.specs ?? []) selected.add(relative(process.cwd(), resolve(report.config.rootDir, spec.file)).replaceAll('\\', '/'));
    for (const child of suite.suites ?? []) visit(child);
  }
  visit(report);
  const sources = readdirSync('src/tests/api', { recursive: true })
    .filter(file => file.endsWith('.api.ts')).map(file => `src/tests/api/${file.replaceAll('\\', '/')}`);
  assert.deepEqual(sources.filter(file => !selected.has(file)).sort(), [],
    'select useful Harness regressions or retire obsolete tests; do not leave silent unselected suites');
  const combined = spawnSync(process.execPath, [resolve('node_modules/@playwright/test/cli.js'), 'test',
    '--config', 'playwright.harness-ci.config.ts', '--list', '--reporter=json'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true' },
  });
  assert.equal(combined.status, 0, combined.stderr);
  const identities = [];
  const combinedFiles = new Set();
  function collect(suite, parents = []) {
    for (const spec of suite.specs ?? []) {
      combinedFiles.add(spec.file);
      identities.push(JSON.stringify([spec.file, ...parents, spec.title]));
    }
    for (const child of suite.suites ?? []) collect(child, [...parents, child.title]);
  }
  collect(JSON.parse(combined.stdout));
  assert.equal(identities.length, 116);
  assert.equal(new Set(identities).size, 116, 'one execution per reviewed contract');
  assert.deepEqual([...combinedFiles].sort(), [...selected].sort());
  assert.match(readFileSync('scripts/run-harness-local-poc.mjs','utf8'), /runCi \? "--config=playwright.harness-ci.config.ts"/);
  const ciSource = readFileSync('playwright.harness-ci.config.ts','utf8');
  assert.doesNotMatch(ciSource, /process.env.TEST_(?:ENV|URL)\s*=/);
  assert.match(readFileSync('scripts/run-harness-local-poc.mjs','utf8'), /mode !== "environment" && !runCi/);


});


test('Jenkins report-management wrapper pins Node before reset or validation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-report-node-'));
  try {
    writeFileSync(join(directory, '.nvmrc'), process.versions.node + '\n');
    const bootstrap = join(directory, 'bootstrap.sh');
    const actual = resolve('scripts/harness-jenkins-node.sh');
    writeFileSync(bootstrap, `source() {
      [[ "$#" == 1 && "$1" == /opt/nvm/nvm.sh ]] || return 96
      [[ "$FAIL_AT" != source ]] || return 23
    }
    nvm() { [[ "$*" == install || "$*" == use ]] && [[ "$NVM_DIR" == /home/jenkinsssh/.nvm ]] || return 96; [[ "$*" != install || "$FAIL_AT" != install ]] || return 23; [[ "$*" != use || "$FAIL_AT" != use ]] || return 23; }
    node() {
      if [[ "$1" == -e ]]; then
        "$REAL_NODE" -e 'if(process.env.FAIL_AT === "version") Object.defineProperty(process.versions,"node",{value:"0.0.0"}); eval(process.argv[1]);' "$2"
      else
        [[ "$FAIL_AT" != command ]] || return 23
        printf '%s\\n' "$*" > "$CALLS_FILE"
      fi
    }
    `);
    for (const command of ['scripts/manage-harness-public-reports.cjs --reset', 'scripts/manage-harness-public-reports.cjs --validate']) {
      for (const [failAt, expected] of [['source',23],['install',23],['use',23],['version',1],['command',23],['',0]]) {
        const calls = join(directory, 'calls');
        rmSync(calls, { force: true });
        const result = spawnSync('/bin/bash', ['-c', 'builtin source "$1"; shift; builtin source "$1" "${@:2}"', 'report-wrapper', bootstrap, actual, ...command.split(' ')], {
          cwd: directory, encoding: 'utf8', env: { PATH: directory, REAL_NODE: process.execPath, FAIL_AT: failAt, CALLS_FILE: calls }
        });
        assert.equal(result.status, expected, `${command}/${failAt}: ${result.stderr}`);
        assert.equal(existsSync(calls), expected === 0);
        if (expected === 0) assert.equal(readFileSync(calls,'utf8').trim(), command);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Harness unit runner places its serialization flag before test filenames', async t => {
  const command=JSON.parse(readFileSync('package.json','utf8')).scripts['harness:unit'];
  assert.equal(command,'node scripts/run-harness-self-check-evidence.mjs');
  const {buildSelfCheckFixture}=require('./fixtures/exui-build-self-check.mock.cjs');
  const f=await buildSelfCheckFixture(t);assert.equal((await f.api.runConfiguredSelfChecks()).status,'passed');
  const argv=JSON.parse(readFileSync(f.argvPath,'utf8')).args;
  assert.deepEqual(argv.slice(0,2),['--test','--test-concurrency=1']);
  assert(argv.indexOf('--test-concurrency=1')<argv.indexOf(f.unitFiles[0]));
  assert.equal(argv.filter(file=>file==='scripts/verify-playwright-pipeline.test.cjs').length,1);
});
