import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, copyFile, cp, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

function findPython3() {
  for (const candidate of ['/usr/bin/python3', '/usr/local/bin/python3']) {
    if (existsSync(candidate)) return candidate;
  }
  const uvBase = '/usr/local/share/uv/python';
  if (existsSync(uvBase)) {
    for (const entry of readdirSync(uvBase)) {
      const bin = join(uvBase, entry, 'bin', 'python3');
      if (existsSync(bin)) return bin;
    }
  }
  return 'python3';
}

const PYTHON3 = findPython3();

function loadRepoBoxDefaults() {
  const defaults = {
    DEFAULT_OCI_IMAGE: 'ghcr.io/vadmbertr/paseo-container:latest',
    DEFAULT_LOCAL_IMAGE: 'paseo-box:local',
    DEFAULT_NAME: 'paseo',
    DEFAULT_XERJ_VOLUME: 'paseo-box-xerj',
    DEFAULT_LOGIN_HARNESSES: 'opencode vibe',
  };
  const boxEnvPath = join(REPO, 'box.env');
  if (!existsSync(boxEnvPath)) return defaults;
  for (const line of readFileSync(boxEnvPath, 'utf8').split('\n')) {
    const match = /^([A-Z0-9_]+)="([^"]*)"$/.exec(line.trim());
    if (match) defaults[match[1]] = match[2];
  }
  return defaults;
}

const REPO_BOX = loadRepoBoxDefaults();

async function makeCleanBin(dir) {
  const binDir = join(dir, 'clean-bin');
  await mkdir(binDir, { recursive: true });
  const tools = [
    'awk', 'bash', 'cat', 'chmod', 'cp', 'dirname', 'env', 'id', 'jq', 'kill',
    'mkdir', 'mktemp', 'mv', 'node', 'nohup', 'rm', 'sed', 'setsid', 'sleep', 'tail',
  ];
  for (const tool of tools) {
    const found = spawnSync('/bin/bash', ['-c', `PATH=${BASE_PATH} command -v ${tool}`], { encoding: 'utf8' });
    const target = found.stdout.trim();
    if (found.status === 0 && target) {
      await symlink(target, join(binDir, tool));
    }
  }
  return binDir;
}

async function writeExec(filePath, content) {
  await writeFile(filePath, content, { mode: 0o755 });
  await chmod(filePath, 0o755);
}

async function setupBoxCopy(dir, files, { includeBoxEnv = true } = {}) {
  const list = [...files];
  if (includeBoxEnv && (list.includes('build.sh') || list.includes('pc')) && existsSync(join(REPO, 'box.env'))) {
    list.push('box.env');
  }
  for (const rel of list) {
    const dest = join(dir, rel);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(REPO, rel), dest);
    const s = await stat(join(REPO, rel));
    await chmod(dest, s.mode);
  }
}

test('build.sh pulls SIF on Apptainer, rejects local build, and keeps Docker sync working', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pc-build-test-')));
  try {
    const box = join(dir, 'box');
    const appBin = join(dir, 'app-bin');
    const docBin = join(dir, 'doc-bin');
    const cleanBin = await makeCleanBin(dir);
    await mkdir(box, { recursive: true });
    await mkdir(appBin, { recursive: true });
    await mkdir(docBin, { recursive: true });
    await setupBoxCopy(box, ['build.sh']);

    const logFile = join(dir, 'calls.log');
    await writeExec(join(appBin, 'apptainer'), `#!/usr/bin/env bash
printf 'APP|%s|%s|%s\n' "$APPTAINER_TMPDIR" "$APPTAINER_CACHEDIR" "$*" >> ${JSON.stringify(logFile)}
`);
    await writeExec(join(docBin, 'docker'), `#!/usr/bin/env bash
printf 'DOC|%s\n' "$*" >> ${JSON.stringify(logFile)}
`);

    // Default action on Apptainer pulls GHCR image into paseo-box.sif.
    let res = spawnSync(join(box, 'build.sh'), [], {
      env: { PATH: `${appBin}:${cleanBin}` },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    // Explicit sync with custom PC_SIF and PASEO_BOX_IMAGE.
    const customSif = join(dir, 'custom.sif');
    res = spawnSync(join(box, 'build.sh'), ['sync'], {
      env: {
        PATH: `${appBin}:${cleanBin}`,
        PC_SIF: customSif,
        PASEO_BOX_IMAGE: 'ghcr.io/example/paseo:v1',
      },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    // Apptainer rejects local build and publish.
    res = spawnSync(join(box, 'build.sh'), ['build'], {
      env: { PATH: `${appBin}:${cleanBin}` },
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /requires Docker/);

    // Docker sync still pulls and tags paseo-box:local.
    res = spawnSync(join(box, 'build.sh'), ['sync'], {
      env: { PATH: `${docBin}:${cleanBin}` },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    // Neither runtime available fails cleanly.
    res = spawnSync(join(box, 'build.sh'), ['sync'], {
      env: { PATH: cleanBin },
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Neither a Docker runtime nor Apptainer/);

    const lines = (await readFile(logFile, 'utf8')).trim().split('\n');
    assert.equal(
      lines[0],
      `APP|${box}/home/.apptainer|${box}/home/.apptainer/cache|pull --force ${box}/paseo-box.sif docker://${REPO_BOX.DEFAULT_OCI_IMAGE}`,
    );
    assert.equal(
      lines[1],
      `APP|${box}/home/.apptainer|${box}/home/.apptainer/cache|pull --force ${customSif} docker://ghcr.io/example/paseo:v1`,
    );
    assert.equal(lines[2], `DOC|pull ${REPO_BOX.DEFAULT_OCI_IMAGE}`);
    assert.equal(lines[3], `DOC|tag ${REPO_BOX.DEFAULT_OCI_IMAGE} ${REPO_BOX.DEFAULT_LOCAL_IMAGE}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pc Apptainer lifecycle manages daemon, binds, env, GPU, index, and PID safety', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-apptainer-test-'));
  try {
    const box = join(dir, 'box');
    const appBin = join(dir, 'app-bin');
    const cleanBin = await makeCleanBin(dir);
    const runDir = join(dir, 'run');
    const xerjDir = join(dir, 'fast-xerj');
    const callsLog = join(dir, 'apptainer-calls.log');
    await mkdir(box, { recursive: true });
    await mkdir(appBin, { recursive: true });
    await setupBoxCopy(box, ['pc']);

    // Mock apptainer: stays alive for paseo-box-entry, records args/env for all calls.
    await writeExec(join(appBin, 'apptainer'), `#!/usr/bin/env bash
printf 'PW_ENV=%s|ARGS=%s\n' "\${APPTAINERENV_PASEO_PASSWORD:-}" "$*" >> ${JSON.stringify(callsLog)}
for arg in "$@"; do
  if [[ "$arg" == "/usr/local/bin/paseo-box-entry" ]]; then
    trap 'exit 0' TERM INT
    echo "mock paseo-box-entry started"
    while true; do sleep 1; done
  fi
done
if [[ "$*" == *"autoindex"* ]]; then
  exit 3
fi
echo "exec-ok"
`);

    const envBase = {
      PATH: `${appBin}:${cleanBin}`,
      PC_RUNTIME_DIR: runDir,
      PC_NAME: 'testpaseo',
      PC_GPU: '0',
    };

    // init creates home, tmp, socket mountpoint, and runtime dir.
    let res = spawnSync(join(box, 'pc'), ['init'], { env: envBase, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal((await stat(join(box, 'home', 'tmp'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(runDir, 'sock'))).mode & 0o777, 0o700);

    // start fails when SIF is missing.
    res = spawnSync(join(box, 'pc'), ['start'], { env: envBase, encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /build\.sh sync/);

    // Create dummy SIF, secrets.env, and dirs.txt.
    await writeFile(join(box, 'paseo-box.sif'), 'dummy-sif');
    await writeFile(join(box, 'secrets.env'), 'PASEO_PASSWORD=replace_me\n');
    await writeFile(join(box, 'dirs.txt'), '# comment\n/data/proj:/workspace\n/data/ro:/ro:ro\n');

    // Placeholder password is rejected.
    res = spawnSync(join(box, 'pc'), ['start'], { env: envBase, encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /PASEO_PASSWORD must be set/);

    // Invalid ports are rejected synchronously.
    await writeFile(join(box, 'secrets.env'), 'PASEO_PASSWORD=secret-pw\n');
    res = spawnSync(join(box, 'pc'), ['start'], {
      env: { ...envBase, PC_XERJ_PORT: '70000' },
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Invalid PC_XERJ_PORT/);

    // Start daemon with custom XERJ dir, GPU enabled, and env password (must not appear in argv).
    res = spawnSync(join(box, 'pc'), ['start'], {
      env: { ...envBase, PC_XERJ_DIR: xerjDir, PC_GPU: '1', PASEO_PASSWORD: 'env-secret-value' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    // Wait for the backgrounded mock daemon to log startup before running other commands.
    let started = false;
    for (let i = 0; i < 200; i += 1) {
      const log = await readFile(join(runDir, 'daemon.log'), 'utf8').catch(() => '');
      if (log.includes('mock paseo-box-entry started')) {
        started = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(started, 'mock daemon did not log startup in time');

    // status reports running + listen address from paseo.pid.
    await mkdir(join(box, 'home', '.paseo'), { recursive: true });
    await writeFile(
      join(box, 'home', '.paseo', 'paseo.pid'),
      JSON.stringify({ pid: 123, listen: '127.0.0.1:41234' }),
    );
    res = spawnSync(join(box, 'pc'), ['status'], { env: envBase, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Status: running/);
    assert.match(res.stdout, /Listen: 127\.0\.0\.1:41234/);

    // paseo and index subcommands execute via apptainer (exit 3 from xerj is accepted).
    res = spawnSync(join(box, 'pc'), ['paseo', 'ls'], { env: envBase, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /exec-ok/);

    res = spawnSync(join(box, 'pc'), ['index', '/workspace/demo', 'dm'], { env: envBase, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);

    // Verify start arguments and secret handling.
    const calls = (await readFile(callsLog, 'utf8')).trim().split('\n');
    assert.match(calls[0], /^PW_ENV=env-secret-value\|/);
    assert.doesNotMatch(calls[0], /ARGS=.*env-secret-value/);
    for (const call of calls) {
      assert.match(call, / --contain --cleanenv --ipc /);
      assert.doesNotMatch(call, / --(?:containall|pid)(?: |$)/);
      assert.ok(call.includes(` --home ${box}/home:/home/paseo `));
      assert.doesNotMatch(call, / --env HOME=/);
    }
    assert.match(calls[0], new RegExp(`--bind ${runDir}/sock:/home/paseo/\\.paseo/terminal-worker/sock:rw`));
    assert.match(calls[0], new RegExp(`--bind ${xerjDir}:/home/paseo/\\.local/share/xerj:rw`));
    assert.match(calls[0], /--bind \/data\/proj:\/workspace:rw/);
    assert.match(calls[0], /--bind \/data\/ro:\/ro:ro/);
    assert.match(calls[0], /--nv/);
    assert.match(calls[0], /--env PASEO_LISTEN=127\.0\.0\.1:auto/);
    assert.match(calls[0], /--env PC_XERJ_PORT=auto/);

    // stop terminates the daemon cleanly and logs stay readable afterward.
    res = spawnSync(join(box, 'pc'), ['stop'], { env: envBase, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    res = spawnSync(join(box, 'pc'), ['status'], { env: envBase, encoding: 'utf8' });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Status: stopped/);

    res = spawnSync(join(box, 'pc'), ['logs'], { env: envBase, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /mock paseo-box-entry started/);

    // PID-reuse protection (Linux /proc/<pid>/stat): mismatched start ticks for a live PID must be treated as stopped.
    if (existsSync('/proc/self/stat')) {
      await writeFile(join(runDir, 'daemon.pid'), `${process.pid} 9999999999999\n`);
      res = spawnSync(join(box, 'pc'), ['status'], { env: envBase, encoding: 'utf8' });
      assert.match(res.stdout, /Status: stopped/);
      res = spawnSync(join(box, 'pc'), ['stop'], { env: envBase, encoding: 'utf8' });
      assert.notEqual(res.status, 0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paseo-box-tui resolves port, writes hosts/config, and forwards argv to paseo-tui', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-tui-test-'));
  try {
    const fakeBin = join(dir, 'bin');
    const fakeHome = join(dir, 'home');
    const outFile = join(dir, 'out');
    const argvFile = join(dir, 'argv');
    await mkdir(fakeBin, { recursive: true });
    await mkdir(join(fakeHome, '.paseo'), { recursive: true });

    await writeExec(join(fakeBin, 'paseo-tui'), `#!/usr/bin/env bash
cp "$PASEO_TUI_CONFIG_DIR/hosts.json" ${JSON.stringify(outFile)}.hosts
cp "$PASEO_TUI_CONFIG_DIR/config.json" ${JSON.stringify(outFile)}.config
printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}
`);

    // 1. Discovers dynamic port from paseo.pid; argv forwarded.
    await writeFile(
      join(fakeHome, '.paseo', 'paseo.pid'),
      JSON.stringify({ pid: 1, listen: '127.0.0.1:45678' }),
    );
    execFileSync('bash', [join(REPO, 'paseo-box-tui'), '--theme', 'opencode2'], {
      env: {
        PATH: `${fakeBin}:${BASE_PATH}`,
        HOME: fakeHome,
        PASEO_HOME: join(fakeHome, '.paseo'),
        PASEO_LISTEN: '127.0.0.1:auto',
        PASEO_BOX_CONFIG_DIR: join(REPO, 'config'),
        PASEO_PASSWORD: 'pw1',
        PASEO_TUI_TERMINAL_SHELL: '/bin/fish',
      },
    });
    let hosts = JSON.parse(await readFile(`${outFile}.hosts`, 'utf8'));
    assert.equal(hosts.hosts[0].url, 'ws://127.0.0.1:45678/ws');
    assert.equal(hosts.hosts[0].password, 'pw1');
    let config = JSON.parse(await readFile(`${outFile}.config`, 'utf8'));
    assert.equal(config.terminalShell, '/bin/fish');
    assert.equal(config.agentDefaults.provider, 'router');
    assert.equal(config.agentDefaults.model, 'orchestrator');
    assert.equal(config.agentDefaults.modeId, 'orchestrator');
    assert.ok(config.agentDefaults.orchestratorPrompt.length > 0);
    const routes = JSON.parse(await readFile(join(REPO, 'config', 'paseo', 'routes.json'), 'utf8'));
    const routeProviders = new Set((routes.roles?.orchestrator?.candidates ?? []).map((c) => c.provider));
    const expectedModes = ['opencode', 'vibe', ...['codex', 'antigravity'].filter((p) => routeProviders.has(p))].sort();
    for (const p of expectedModes) {
      assert.ok(config.agentDefaults.orchestratorModes[p], `missing orchestratorModes.${p}`);
    }
    assert.deepEqual(Object.keys(config.agentDefaults.orchestratorModes).sort(), expectedModes);
    assert.deepEqual((await readFile(argvFile, 'utf8')).trim().split('\n'), ['--theme', 'opencode2']);

    // 1b. Routes with Codex and Antigravity add their full-access orchestratorModes automatically.
    const personalCfgDir = join(dir, 'personal-cfg');
    await mkdir(join(personalCfgDir, 'paseo'), { recursive: true });
    await copyFile(join(REPO, 'config', 'paseo', 'orchestrator.md'), join(personalCfgDir, 'paseo', 'orchestrator.md'));
    await writeFile(
      join(personalCfgDir, 'paseo', 'routes.json'),
      JSON.stringify({
        router: { defaultRole: 'orchestrator', defaultMode: 'orchestrator' },
        roles: {
          orchestrator: {
            promptFile: 'orchestrator.md',
            candidates: [
              { provider: 'codex', model: 'gpt-6.2-sol', thinking: 'high' },
              { provider: 'antigravity', model: 'gemini-4-neon', thinking: 'high' },
              { provider: 'vibe', model: 'zai-glm-5-3', thinking: 'high' },
              { provider: 'opencode', model: 'mistral/zai-glm-5-3' },
            ],
          },
        },
      }),
    );
    execFileSync('bash', [join(REPO, 'paseo-box-tui')], {
      env: {
        PATH: `${fakeBin}:${BASE_PATH}`,
        HOME: fakeHome,
        PASEO_HOME: join(fakeHome, '.paseo'),
        PASEO_BOX_CONFIG_DIR: personalCfgDir,
        PASEO_PASSWORD: 'pw-personal',
      },
    });
    config = JSON.parse(await readFile(`${outFile}.config`, 'utf8'));
    assert.deepEqual(
      Object.keys(config.agentDefaults.orchestratorModes).sort(),
      ['antigravity', 'codex', 'opencode', 'vibe'],
    );
    assert.deepEqual(config.agentDefaults.orchestratorModes.codex, {
      modeId: 'full-access',
      model: 'gpt-6.2-sol',
      thinkingOptionId: 'high',
    });
    assert.deepEqual(config.agentDefaults.orchestratorModes.antigravity, {
      modeId: 'full-access',
      model: 'gemini-4-neon',
      thinkingOptionId: 'high',
    });

    // 2. Rewrites 0.0.0.0:6767 and leaves terminalShell null when unset.
    execFileSync('bash', [join(REPO, 'paseo-box-tui')], {
      env: {
        PATH: `${fakeBin}:${BASE_PATH}`,
        HOME: fakeHome,
        PASEO_HOME: join(fakeHome, '.paseo'),
        PASEO_BOX_CONFIG_DIR: join(REPO, 'config'),
        PASEO_LISTEN: '0.0.0.0:6767',
        PASEO_PASSWORD: 'pw2',
      },
    });
    hosts = JSON.parse(await readFile(`${outFile}.hosts`, 'utf8'));
    assert.equal(hosts.hosts[0].url, 'ws://127.0.0.1:6767/ws');
    config = JSON.parse(await readFile(`${outFile}.config`, 'utf8'));
    assert.equal(config.terminalShell, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pc routes plain and tui invocations to paseo-box-tui', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-route-test-'));
  try {
    const box = join(dir, 'box');
    const docBin = join(dir, 'doc-bin');
    const cleanBin = await makeCleanBin(dir);
    const stateFile = join(dir, 'docker.state');
    const callsLog = join(dir, 'docker-calls.log');
    await mkdir(box, { recursive: true });
    await mkdir(docBin, { recursive: true });
    await setupBoxCopy(box, ['pc']);

    await writeExec(join(docBin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}
case "$1" in
  inspect)
    printf '%s healthy\\n' "$(cat ${JSON.stringify(stateFile)})"
    ;;
esac
`);
    const docEnv = { PATH: `${docBin}:${cleanBin}`, PC_NAME: 'testpaseo' };
    await writeFile(stateFile, 'running\n');

    const runInPty = (args) =>
      spawnSync(
        PYTHON3,
        [
          '-c',
          'import os, pty, subprocess, sys; m, s = pty.openpty(); rc = subprocess.run(sys.argv[1:], stdin=s, stdout=s, stderr=s).returncode; os.close(s); os.close(m); raise SystemExit(rc)',
          join(box, 'pc'),
          ...args,
        ],
        { env: { ...docEnv, PATH: `${docBin}:${cleanBin}:/usr/bin` }, encoding: 'utf8' },
      );

    let res = runInPty([]);
    assert.equal(res.status, 0, res.stderr);
    res = runInPty(['tui', '--theme', 'opencode2']);
    assert.equal(res.status, 0, res.stderr);
    res = spawnSync('bash', [join(box, 'pc'), 'bogus-subcommand'], { env: docEnv, encoding: 'utf8' });
    assert.equal(res.status, 2);

    const calls = await readFile(callsLog, 'utf8');
    const tuiCalls = calls.split('\n').filter((c) => c.includes('paseo-box-tui') && !c.includes('test -x'));
    assert.equal(tuiCalls.length, 2);
    assert.match(tuiCalls[0], /\/usr\/local\/bin\/paseo-box-tui$/);
    assert.match(tuiCalls[1], /\/usr\/local\/bin\/paseo-box-tui --theme opencode2$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build.sh resolves gh_token from env, secrets.env, or gh CLI and omits it when absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-secret-test-'));
  try {
    const box = join(dir, 'box');
    const docBin = join(dir, 'doc-bin');
    const ghBin = join(dir, 'gh-bin');
    const cleanBin = await makeCleanBin(dir);
    const logFile = join(dir, 'calls.log');
    await mkdir(box, { recursive: true });
    await mkdir(docBin, { recursive: true });
    await mkdir(ghBin, { recursive: true });
    await setupBoxCopy(box, ['build.sh']);
    await writeExec(join(docBin, 'docker'), `#!/usr/bin/env bash
printf '%s|%s\\n' "\${GH_TOKEN:-}" "$*" >> ${JSON.stringify(logFile)}
`);
    await writeExec(join(ghBin, 'gh'), `#!/usr/bin/env bash
if [[ "$1 $2" == "auth token" ]]; then
  printf 'tok-from-gh\\n'
fi
`);

    // 1. Explicit GH_TOKEN in environment wins.
    let res = spawnSync(join(box, 'build.sh'), ['build'], {
      env: { PATH: `${docBin}:${ghBin}:${cleanBin}`, GH_TOKEN: 'tok-from-env' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    // 2. Absent everywhere -> no --secret passed.
    res = spawnSync(join(box, 'build.sh'), ['build'], {
      env: { PATH: `${docBin}:${cleanBin}` },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    // 3. Placeholder in secrets.env falls through to gh auth token.
    await writeFile(join(box, 'secrets.env'), 'PASEO_PASSWORD=pw\nGH_TOKEN=replace_me\n');
    res = spawnSync(join(box, 'build.sh'), ['build'], {
      env: { PATH: `${docBin}:${ghBin}:${cleanBin}` },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    // 4. Real GH_TOKEN in secrets.env is used ahead of gh CLI.
    await writeFile(join(box, 'secrets.env'), 'PASEO_PASSWORD=pw\nGH_TOKEN=tok-from-secrets\n');
    res = spawnSync(join(box, 'build.sh'), ['build'], {
      env: { PATH: `${docBin}:${ghBin}:${cleanBin}` },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);

    const lines = (await readFile(logFile, 'utf8')).trim().split('\n');
    assert.match(lines[0], /^tok-from-env\|build --secret id=gh_token,env=GH_TOKEN /);
    assert.equal(lines[1], `|build -t ${REPO_BOX.DEFAULT_LOCAL_IMAGE} ${box}`);
    assert.doesNotMatch(lines[1], /gh_token/);
    assert.match(lines[2], /^tok-from-gh\|build --secret id=gh_token,env=GH_TOKEN /);
    assert.match(lines[3], /^tok-from-secrets\|build --secret id=gh_token,env=GH_TOKEN /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('config/pc-xerj discovers dynamic XERJ_URL from xerj.url and respects explicit env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-xerj-test-'));
  try {
    const fakeBin = join(dir, 'bin');
    const xdgData = join(dir, 'share');
    await mkdir(fakeBin, { recursive: true });
    await mkdir(join(xdgData, 'xerj'), { recursive: true });
    await writeFile(join(xdgData, 'xerj', 'admin.key'), 'test-key');
    await writeFile(join(xdgData, 'xerj', 'xerj.url'), 'http://127.0.0.1:34567\n');

    await writeExec(join(fakeBin, 'xerj'), `#!/usr/bin/env bash
printf '%s|%s\n' "$XERJ_URL" "$XERJ_API_KEY"
`);

    let out = execFileSync(join(REPO, 'config', 'pc-xerj'), [], {
      env: { PATH: `${fakeBin}:${BASE_PATH}`, XDG_DATA_HOME: xdgData },
      encoding: 'utf8',
    }).trim();
    assert.equal(out, 'http://127.0.0.1:34567|test-key');

    out = execFileSync(join(REPO, 'config', 'pc-xerj'), [], {
      env: {
        PATH: `${fakeBin}:${BASE_PATH}`,
        XDG_DATA_HOME: xdgData,
        XERJ_URL: 'http://127.0.0.1:19999',
      },
      encoding: 'utf8',
    }).trim();
    assert.equal(out, 'http://127.0.0.1:19999|test-key');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paseo-box-entry pick_free_ports selects 3 consecutive XERJ ports and a disjoint Paseo port', () => {
  const out = execFileSync('bash', ['-c', `
    eval "$(sed -n '/^pick_free_ports()/,/^}/p' ${JSON.stringify(join(REPO, 'paseo-box-entry'))})"
    x="$(pick_free_ports 3)"
    p="$(pick_free_ports 1 "$x" "$((x + 2))")"
    printf '%s %s\n' "$x" "$p"
  `], { encoding: 'utf8' }).trim();
  const [xerjPort, paseoPort] = out.split(' ').map(Number);
  assert.ok(xerjPort >= 20000 && xerjPort <= 60000, `unexpected xerjPort: ${xerjPort}`);
  assert.ok(paseoPort >= 1024 && paseoPort <= 65535, `unexpected paseoPort: ${paseoPort}`);
  assert.ok(paseoPort < xerjPort || paseoPort > xerjPort + 2, `ports overlap: ${xerjPort}, ${paseoPort}`);
});

test('pc refreshes Paseo providers after login and on TUI attach to a running container', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-refresh-test-'));
  try {
    const box = join(dir, 'box');
    const docBin = join(dir, 'doc-bin');
    const appBin = join(dir, 'app-bin');
    const cleanBin = await makeCleanBin(dir);
    const stateFile = join(dir, 'docker.state');
    const callsLog = join(dir, 'docker-calls.log');
    const appCallsLog = join(dir, 'app-calls.log');
    const runDir = join(dir, 'run');
    await mkdir(box, { recursive: true });
    await mkdir(docBin, { recursive: true });
    await mkdir(appBin, { recursive: true });
    await setupBoxCopy(box, ['pc']);

    await writeExec(join(docBin, 'docker'), `#!/usr/bin/env bash
printf '%s\n' "$*" >> ${JSON.stringify(callsLog)}
case "$1" in
  inspect)
    state="$(cat ${JSON.stringify(stateFile)})"
    if [[ "$*" == *"Health.Status"* ]]; then
      printf '%s healthy\n' "$state"
    else
      printf '%s\n' "$state"
    fi
    ;;
  start)
    echo running > ${JSON.stringify(stateFile)}
    ;;
  exec)
    if [[ "\${FAIL_LOGIN:-0}" == 1 && "$*" == *"vibe-acp --setup"* ]]; then
      exit 1
    fi
    ;;
esac
`);

    const docEnv = { PATH: `${docBin}:${cleanBin}`, PC_NAME: 'testpaseo' };

    // 1. Login refreshes the corresponding Paseo provider (opencode and vibe).
    await writeFile(stateFile, 'running\n');
    let res = spawnSync(join(box, 'pc'), ['login', 'vibe'], { env: docEnv, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    res = spawnSync(join(box, 'pc'), ['login', 'opencode'], { env: docEnv, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);

    // Failed login must not trigger a provider refresh.
    await writeFile(callsLog, '');
    res = spawnSync(join(box, 'pc'), ['login', 'vibe'], {
      env: { ...docEnv, FAIL_LOGIN: '1' },
      encoding: 'utf8',
    });
    assert.notEqual(res.status, 0);
    const failedCalls = await readFile(callsLog, 'utf8');
    assert.doesNotMatch(failedCalls, /refreshProvidersSnapshot/);

    // Verify login refreshes with the expected provider IDs.
    await writeFile(callsLog, '');
    res = spawnSync(join(box, 'pc'), ['login', 'vibe'], { env: docEnv, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    res = spawnSync(join(box, 'pc'), ['login', 'opencode'], { env: docEnv, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    let calls = await readFile(callsLog, 'utf8');
    assert.match(calls, /exec --user paseo testpaseo node --input-type=module -e [\s\S]*refreshProvidersSnapshot[\s\S]* -- vibe/);
    assert.match(calls, /exec --user paseo testpaseo node --input-type=module -e [\s\S]*refreshProvidersSnapshot[\s\S]* -- opencode/);

    const runPcInPty = (env = docEnv) =>
      spawnSync(
        PYTHON3,
        [
          '-c',
          'import os, pty, subprocess, sys; m, s = pty.openpty(); rc = subprocess.run(sys.argv[1:], stdin=s, stdout=s, stderr=s).returncode; os.close(s); os.close(m); raise SystemExit(rc)',
          join(box, 'pc'),
        ],
        { env, encoding: 'utf8' },
      );

    // 2. Opening TUI on an already-running container triggers a detached all-provider refresh.
    await writeFile(callsLog, '');
    await writeFile(stateFile, 'running\n');
    res = runPcInPty();
    assert.equal(res.status, 0, res.stderr);
    calls = await readFile(callsLog, 'utf8');
    assert.match(calls, /exec -d --user paseo testpaseo node --input-type=module -e [\s\S]*refreshProvidersSnapshot/);
    assert.match(calls, /paseo-box-tui/);
    // Attach does not run the cold-start provider readiness wait.
    assert.doesNotMatch(calls, /getProvidersSnapshot/);

    // 3. Opening TUI on a stopped container starts it without a redundant background refresh,
    //    but waits for provider discovery so the first prompt has a ready provider.
    await writeFile(callsLog, '');
    await writeFile(stateFile, 'exited\n');
    res = runPcInPty();
    assert.equal(res.status, 0, res.stderr);
    calls = await readFile(callsLog, 'utf8');
    assert.match(calls, /^start testpaseo$/m);
    assert.doesNotMatch(calls, /refreshProvidersSnapshot/);
    assert.match(calls, /node --input-type=module -e [\s\S]*getProvidersSnapshot/);

    // 4. Apptainer login runs via call (not exec) and refreshes the provider afterward.
    await writeFile(join(box, 'paseo-box.sif'), 'dummy-sif');
    await writeFile(join(box, 'secrets.env'), 'PASEO_PASSWORD=secret-pw\n');
    await writeExec(join(appBin, 'apptainer'), `#!/usr/bin/env bash
printf '%s\n' "$*" >> ${JSON.stringify(appCallsLog)}
for arg in "$@"; do
  if [[ "$arg" == "/usr/local/bin/paseo-box-entry" ]]; then
    trap 'exit 0' TERM INT
    while true; do sleep 1; done
  fi
done
`);
    const appEnv = {
      PATH: `${appBin}:${cleanBin}`,
      PC_RUNTIME_DIR: runDir,
      PC_NAME: 'testpaseo',
      PC_GPU: '0',
    };
    res = spawnSync(join(box, 'pc'), ['start'], { env: appEnv, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    try {
      res = spawnSync(join(box, 'pc'), ['login', 'vibe'], { env: appEnv, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      const appCalls = await readFile(appCallsLog, 'utf8');
      assert.match(appCalls, /vibe-acp --setup/);
      assert.match(appCalls, /refreshProvidersSnapshot[\s\S]* -- vibe/);

      await writeFile(
        join(box, 'home', '.paseo', 'paseo.pid'),
        JSON.stringify({ listen: '127.0.0.1:41234' }),
      );
      res = runPcInPty(appEnv);
      assert.equal(res.status, 0, res.stderr);
      const tuiCall = (await readFile(appCallsLog, 'utf8')).split('\n')
        .find((call) => call.endsWith('/usr/local/bin/paseo-box-tui') && !call.includes('test -x'));
      assert.match(tuiCall, / --env PASEO_LISTEN=127\.0\.0\.1:auto /);
    } finally {
      spawnSync(join(box, 'pc'), ['stop'], { env: appEnv, encoding: 'utf8' });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('shared launchers isolate base and personal Docker tags, mounts, login harnesses, and overrides', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pc-variants-test-')));
  try {
    const baseBox = join(dir, 'base-box');
    const personalBox = join(dir, 'personal-box');
    const docBin = join(dir, 'doc-bin');
    const appBin = join(dir, 'app-bin');
    const cleanBin = await makeCleanBin(dir);
    const docLog = join(dir, 'docker.log');
    const appLog = join(dir, 'apptainer.log');
    const stateFile = join(dir, 'state');

    await mkdir(baseBox, { recursive: true });
    await mkdir(personalBox, { recursive: true });
    await mkdir(docBin, { recursive: true });
    await mkdir(appBin, { recursive: true });
    await setupBoxCopy(baseBox, ['build.sh', 'pc'], { includeBoxEnv: false });
    await setupBoxCopy(personalBox, ['build.sh', 'pc'], { includeBoxEnv: false });
    await writeFile(
      join(personalBox, 'box.env'),
      [
        'DEFAULT_OCI_IMAGE="ghcr.io/vadmbertr/my-paseo-container:latest"',
        'DEFAULT_LOCAL_IMAGE="my-paseo-box:local"',
        'DEFAULT_NAME="my-paseo"',
        'DEFAULT_XERJ_VOLUME="my-paseo-box-xerj"',
        'DEFAULT_LOGIN_HARNESSES="codex agy vibe opencode"',
        '',
      ].join('\n'),
    );

    await writeExec(join(docBin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(docLog)}
if [[ "$1" == inspect ]]; then
  state="$(cat ${JSON.stringify(stateFile)})"
  [[ -n "$state" ]] || exit 1
  printf '%s\\n' "$state"
fi
`);
    await writeExec(join(appBin, 'apptainer'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(appLog)}
`);

    const docEnv = { PATH: `${docBin}:${cleanBin}`, PASEO_PASSWORD: 'pw' };
    const appEnv = { PATH: `${appBin}:${cleanBin}`, PC_GPU: '0' };

    // 1. Base build/sync uses paseo-box:local and never touches my-paseo-box:local.
    assert.equal(spawnSync(join(baseBox, 'build.sh'), ['build'], { env: docEnv, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync(join(baseBox, 'build.sh'), ['sync'], { env: docEnv, encoding: 'utf8' }).status, 0);
    const baseBuildLog = await readFile(docLog, 'utf8');
    assert.match(baseBuildLog, /build -t paseo-box:local /);
    assert.match(baseBuildLog, /pull ghcr\.io\/vadmbertr\/paseo-container:latest/);
    assert.match(baseBuildLog, /tag ghcr\.io\/vadmbertr\/paseo-container:latest paseo-box:local/);
    assert.doesNotMatch(baseBuildLog, /my-paseo-box:local/);

    // 2. Personal build/sync uses my-paseo-box:local and never touches paseo-box:local.
    await writeFile(docLog, '');
    assert.equal(spawnSync(join(personalBox, 'build.sh'), ['build'], { env: docEnv, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync(join(personalBox, 'build.sh'), ['sync'], { env: docEnv, encoding: 'utf8' }).status, 0);
    const personalBuildLog = await readFile(docLog, 'utf8');
    assert.match(personalBuildLog, /build -t my-paseo-box:local /);
    assert.match(personalBuildLog, /pull ghcr\.io\/vadmbertr\/my-paseo-container:latest/);
    assert.match(personalBuildLog, /tag ghcr\.io\/vadmbertr\/my-paseo-container:latest my-paseo-box:local/);
    assert.doesNotMatch(personalBuildLog, /(^| )paseo-box:local/);

    // 3. Docker start uses matching image, container name, and XERJ volume, while respecting PC_IMAGE.
    await writeFile(stateFile, '');
    await writeFile(docLog, '');
    assert.equal(spawnSync(join(baseBox, 'pc'), ['start'], { env: docEnv, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync(join(personalBox, 'pc'), ['start'], { env: docEnv, encoding: 'utf8' }).status, 0);
    assert.equal(
      spawnSync(join(personalBox, 'pc'), ['start'], { env: { ...docEnv, PC_IMAGE: 'custom/image:dev' }, encoding: 'utf8' }).status,
      0,
    );
    const startLog = await readFile(docLog, 'utf8');
    assert.match(startLog, /run -d --name paseo .* -v paseo-box-xerj:\/home\/paseo\/\.local\/share\/xerj:rw .* paseo-box:local/);
    assert.match(startLog, /run -d --name my-paseo .* -v my-paseo-box-xerj:\/home\/paseo\/\.local\/share\/xerj:rw .* my-paseo-box:local/);
    assert.match(startLog, /run -d --name my-paseo .* custom\/image:dev/);

    // 4. Login harnesses: base rejects codex/agy; personal accepts codex/agy/vibe/opencode and refreshes providers.
    await writeFile(stateFile, 'running');
    let res = spawnSync(join(baseBox, 'pc'), ['login', 'codex'], { env: docEnv, encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Unknown harness 'codex' \(options: opencode, vibe\)/);
    res = spawnSync(join(baseBox, 'pc'), ['login', 'agy'], { env: docEnv, encoding: 'utf8' });
    assert.notEqual(res.status, 0);

    await writeFile(docLog, '');
    for (const harness of ['codex', 'agy', 'vibe', 'opencode']) {
      res = spawnSync(join(personalBox, 'pc'), ['login', harness], { env: docEnv, encoding: 'utf8' });
      assert.equal(res.status, 0, `${harness}: ${res.stderr}`);
    }
    const loginLog = await readFile(docLog, 'utf8');
    assert.match(loginLog, /--user paseo my-paseo codex login --device-auth/);
    assert.match(loginLog, /refreshProvidersSnapshot[\s\S]* -- codex/);
    assert.match(loginLog, /--user paseo my-paseo env SSH_CONNECTION=1 agy/);
    assert.match(loginLog, /refreshProvidersSnapshot[\s\S]* -- antigravity/);
    assert.match(loginLog, /refreshProvidersSnapshot[\s\S]* -- vibe/);
    assert.match(loginLog, /refreshProvidersSnapshot[\s\S]* -- opencode/);

    // 5. Apptainer exec passes CODEX_HOME only in the personal variant and honors PC_SIF.
    const customSif = join(dir, 'override.sif');
    await writeFile(customSif, 'sif');
    const baseRun = join(dir, 'run-base');
    const persRun = join(dir, 'run-pers');
    await mkdir(baseRun, { recursive: true });
    await mkdir(persRun, { recursive: true });
    await writeFile(join(baseRun, 'daemon.pid'), `${process.pid}\n`);
    await writeFile(join(persRun, 'daemon.pid'), `${process.pid}\n`);

    await writeFile(appLog, '');
    res = spawnSync(join(baseBox, 'pc'), ['paseo', 'ls'], {
      env: { ...appEnv, PC_SIF: customSif, PC_RUNTIME_DIR: baseRun },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const baseAppLog = await readFile(appLog, 'utf8');
    assert.match(baseAppLog, new RegExp(customSif.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(baseAppLog, /CODEX_HOME/);

    await writeFile(appLog, '');
    res = spawnSync(join(personalBox, 'pc'), ['paseo', 'ls'], {
      env: { ...appEnv, PC_SIF: customSif, PC_RUNTIME_DIR: persRun },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const persAppLog = await readFile(appLog, 'utf8');
    assert.match(persAppLog, /--env CODEX_HOME=\/home\/paseo\/\.codex/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('config/sync seeds fresh and existing homes cleanly across two runs, with optional sync.local', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pc-sync-test-')));
  try {
    // 1. Base config/sync (without sync.local): two runs on a fresh home preserve user edits and avoid duplicates.
    const baseCfgSrc = join(dir, 'base-cfg');
    await cp(join(REPO, 'config'), baseCfgSrc, { recursive: true });
    await rm(join(baseCfgSrc, 'sync.local'), { force: true });

    const home1 = join(dir, 'home-base');
    const env1 = {
      PATH: BASE_PATH,
      HOME: home1,
      PASEO_HOME: join(home1, '.paseo'),
      XDG_CONFIG_HOME: join(home1, '.config'),
      XDG_DATA_HOME: join(home1, '.local', 'share'),
    };
    let res = spawnSync('bash', [join(baseCfgSrc, 'sync')], { env: env1, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);

    // Customize user files and Paseo config, then run sync a second time.
    await writeFile(join(home1, '.config', 'opencode', 'AGENTS.md'), '# user custom agents\n');
    const paseoCfgPath1 = join(home1, '.paseo', 'config.json');
    const cfg1 = JSON.parse(await readFile(paseoCfgPath1, 'utf8'));
    const initialProfileCount = cfg1.daemon.agentProfiles.length;
    cfg1.daemon.appendSystemPrompt += '\n\nUser custom rule.';
    cfg1.daemon.agentProfiles.push({ id: 'user-custom', name: 'Custom', provider: 'vibe', model: 'custom' });
    await writeFile(paseoCfgPath1, JSON.stringify(cfg1, null, 2));

    res = spawnSync('bash', [join(baseCfgSrc, 'sync')], { env: env1, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await readFile(join(home1, '.config', 'opencode', 'AGENTS.md'), 'utf8'), '# user custom agents\n');
    const cfg1After = JSON.parse(await readFile(paseoCfgPath1, 'utf8'));
    assert.equal(cfg1After.daemon.agentProfiles.length, initialProfileCount + 1);
    assert.ok(cfg1After.daemon.agentProfiles.some((p) => p.id === 'user-custom'));
    const paragraphs1 = cfg1After.daemon.appendSystemPrompt.split('\n\n');
    assert.equal(paragraphs1.at(-1), 'User custom rule.');
    assert.equal(new Set(paragraphs1).size, paragraphs1.length);

    // 2. Existing home with overlay sync.local: migrates legacy entries, preserves user edits, idempotent on second run.
    const overlayCfgSrc = join(dir, 'overlay-cfg');
    await cp(baseCfgSrc, overlayCfgSrc, { recursive: true });
    await mkdir(join(overlayCfgSrc, 'codex'), { recursive: true });
    await mkdir(join(overlayCfgSrc, 'antigravity'), { recursive: true });
    await mkdir(join(overlayCfgSrc, 'paseo-ecologits'), { recursive: true });
    await writeFile(join(overlayCfgSrc, 'codex', 'AGENTS.md'), '# codex seed\n');
    await writeFile(join(overlayCfgSrc, 'antigravity', 'GEMINI.md'), '# agy seed\n');
    await writeFile(join(overlayCfgSrc, 'paseo-ecologits', 'models.json'), '{"models":{}}\n');
    await writeFile(
      join(overlayCfgSrc, 'sync.local'),
      `
codex="\${CODEX_HOME:-\$HOME/.codex}"
agy="\$HOME/.gemini/config"
ecologits_cfg="\${XDG_CONFIG_HOME:-\$HOME/.config}/paseo-ecologits"
mkdir -p "\$codex" "\$agy/skills" "\$ecologits_cfg"
cp -an "\$src/paseo-ecologits/models.json" "\$ecologits_cfg/"
cp -an "\$src/codex/AGENTS.md" "\$codex/"
cp -an "\$src/antigravity/GEMINI.md" "\$agy/"
cp -an "\$src/antigravity/GEMINI.md" "\$HOME/.gemini/"
cp -an "\$src/skills/." "\$agy/skills/"
merge "\$agy/mcp_config.json" '.mcpServers.xerj //= {command:"/usr/local/bin/pc-xerj",args:["mcp"]}'
if [[ -e "\$PASEO_HOME/config.json" ]]; then
  merge "\$PASEO_HOME/config.json" '
    (if (.daemon.appendSystemPrompt | type) == "string" then
      .daemon.appendSystemPrompt |= (split("\\n\\n") | map(select(. != "LEGACY_PERSONAL_PROMPT")) | join("\\n\\n"))
    else . end) |
    (if (.daemon.agentProfiles | type) == "array" then
      (\$defaults[0].daemon.agentProfiles | INDEX(.id)) as \$defaultProfiles |
      .daemon.agentProfiles |= map(
        if .id == "pc-orchestrator" and .provider == "codex" and .model == "gpt-6.2-sol" and (.modeId == null or .modeId == "full-access")
        then \$defaultProfiles["pc-orchestrator"]
        else . end
      )
    else . end)
  ' --slurpfile defaults "\$src/paseo/defaults.json"
fi
`,
    );

    const home2 = join(dir, 'home-existing');
    await mkdir(join(home2, '.paseo'), { recursive: true });
    await mkdir(join(home2, '.codex'), { recursive: true });
    await writeFile(join(home2, '.codex', 'AGENTS.md'), '# user codex notes\n');
    await writeFile(
      join(home2, '.paseo', 'config.json'),
      JSON.stringify({
        daemon: {
          appendSystemPrompt: 'LEGACY_PERSONAL_PROMPT\n\nKeep my personal note.',
          agentProfiles: [
            { id: 'pc-orchestrator', provider: 'codex', model: 'gpt-6.2-sol' },
            { id: 'pc-fixer', provider: 'vibe', model: 'user-chosen', modeId: 'ask' },
          ],
        },
      }),
    );
    const env2 = {
      PATH: BASE_PATH,
      HOME: home2,
      PASEO_HOME: join(home2, '.paseo'),
      XDG_CONFIG_HOME: join(home2, '.config'),
      XDG_DATA_HOME: join(home2, '.local', 'share'),
    };
    res = spawnSync('bash', [join(overlayCfgSrc, 'sync')], { env: env2, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);

    const firstSnap = await readFile(join(home2, '.paseo', 'config.json'), 'utf8');
    const cfg2 = JSON.parse(firstSnap);
    assert.doesNotMatch(cfg2.daemon.appendSystemPrompt, /LEGACY_PERSONAL_PROMPT/);
    assert.match(cfg2.daemon.appendSystemPrompt, /Keep my personal note\.$/);
    const orch = cfg2.daemon.agentProfiles.find((p) => p.id === 'pc-orchestrator');
    assert.equal(orch.provider, 'router');
    assert.equal(orch.modeId, 'router');
    const fixer = cfg2.daemon.agentProfiles.find((p) => p.id === 'pc-fixer');
    assert.equal(fixer.model, 'user-chosen');
    assert.equal(fixer.modeId, 'ask');
    assert.equal(await readFile(join(home2, '.codex', 'AGENTS.md'), 'utf8'), '# user codex notes\n');
    assert.equal(await readFile(join(home2, '.gemini', 'config', 'GEMINI.md'), 'utf8'), '# agy seed\n');
    const agyMcp = JSON.parse(await readFile(join(home2, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(agyMcp.mcpServers.xerj, { command: '/usr/local/bin/pc-xerj', args: ['mcp'] });

    // Second run must be completely idempotent and leave no duplicate entries.
    res = spawnSync('bash', [join(overlayCfgSrc, 'sync')], { env: env2, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await readFile(join(home2, '.paseo', 'config.json'), 'utf8'), firstSnap);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
