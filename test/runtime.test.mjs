import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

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

async function setupBoxCopy(dir, files) {
  for (const rel of files) {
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
      `APP|${box}/home/.apptainer|${box}/home/.apptainer/cache|pull --force ${box}/paseo-box.sif docker://ghcr.io/vadmbertr/paseo-container:latest`,
    );
    assert.equal(
      lines[1],
      `APP|${box}/home/.apptainer|${box}/home/.apptainer/cache|pull --force ${customSif} docker://ghcr.io/example/paseo:v1`,
    );
    assert.equal(lines[2], 'DOC|pull ghcr.io/vadmbertr/paseo-container:latest');
    assert.equal(lines[3], 'DOC|tag ghcr.io/vadmbertr/paseo-container:latest paseo-box:local');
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
    assert.match(calls[0], /--containall/);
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
    for (const p of ['opencode', 'vibe']) {
      assert.ok(config.agentDefaults.orchestratorModes[p], `missing orchestratorModes.${p}`);
    }
    assert.deepEqual(Object.keys(config.agentDefaults.orchestratorModes).sort(), ['opencode', 'vibe']);
    assert.deepEqual((await readFile(argvFile, 'utf8')).trim().split('\n'), ['--theme', 'opencode2']);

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
        'python3',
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
    assert.match(lines[1], /^\|build -t paseo-box:local /);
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

    const runPcInPty = () =>
      spawnSync(
        'python3',
        [
          '-c',
          'import os, pty, subprocess, sys; m, s = pty.openpty(); rc = subprocess.run(sys.argv[1:], stdin=s, stdout=s, stderr=s).returncode; os.close(s); os.close(m); raise SystemExit(rc)',
          join(box, 'pc'),
        ],
        { env: { ...docEnv, PATH: `${docBin}:${cleanBin}:/usr/bin` }, encoding: 'utf8' },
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
    } finally {
      spawnSync(join(box, 'pc'), ['stop'], { env: appEnv, encoding: 'utf8' });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
