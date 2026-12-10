// Tests for docs/install.sh: syntax across POSIX shells, non-TTY / NO_COLOR plain output,
// real TTY animated progress bar + cursor hide/restore, checksum mismatch error path, and
// clean argument forwarding to `ai-user-portal admin`, or to `ai-user-portal up` when the arguments start with up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const INSTALLER = path.join(ROOT, 'docs', 'install.sh');

const osName = process.platform === 'darwin' ? 'darwin' : 'linux';
const archName = process.arch === 'arm64' ? 'arm64' : 'x64';
const ASSET = `ai-user-portal-${osName}-${archName}`;

// Fake binary script large enough (~320 KB) to stream across multiple chunks so the progress bar animates.
const FAKE_BIN_HEADER = '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "1.99.0"; exit 0; fi\necho "ADMIN_STARTED:$*"\nexit 0\n';
const FAKE_BIN = Buffer.from(FAKE_BIN_HEADER + '#'.repeat(320 * 1024) + '\n');
const FAKE_SHA = crypto.createHash('sha256').update(FAKE_BIN).digest('hex');

let server;
let baseUrl;
let mode = 'ok'; // 'ok' | 'bad-sha' | '404' | 'no-length'
let chunkDelayMs = 0;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === `/${ASSET}`) {
      if (mode === '404') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      const headers = { 'Content-Type': 'application/octet-stream' };
      if (mode !== 'no-length') headers['Content-Length'] = String(FAKE_BIN.length);
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      if (chunkDelayMs <= 0) {
        res.end(FAKE_BIN);
        return;
      }
      const chunkSize = Math.ceil(FAKE_BIN.length / 5);
      let offset = 0;
      const push = () => {
        if (offset >= FAKE_BIN.length) { res.end(); return; }
        res.write(FAKE_BIN.subarray(offset, offset + chunkSize));
        offset += chunkSize;
        setTimeout(push, chunkDelayMs);
      };
      push();
      return;
    }
    if (req.url === '/SHA256SUMS') {
      const hash = mode === 'bad-sha' ? '0'.repeat(64) : FAKE_SHA;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${hash}  ${ASSET}\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(r => server.close(r));
});

const mkHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-install-test-'));

function runAsync(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out: ${cmd} ${args.join(' ')}`)); }, 15000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

// Run install.sh inside a real pseudo-terminal using python3's pty module (works on both macOS and Linux).
function runInPty(extraEnv = {}, extraArgs = []) {
  const py = `
import os, pty, select, subprocess, sys
master, slave = pty.openpty()
env = os.environ.copy()
p = subprocess.Popen(
    ['sh', sys.argv[1], *sys.argv[2:]],
    stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True
)
os.close(slave)
chunks = []
while True:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            data = os.read(master, 4096)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
    elif p.poll() is not None:
        break
os.close(master)
rc = p.wait()
sys.stdout.buffer.write(b''.join(chunks))
sys.exit(rc)
`;
  return runAsync('python3', ['-c', py, INSTALLER, ...extraArgs], {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    NO_COLOR: '',
    ...extraEnv,
  });
}

test('docs/install.sh passes syntax check in sh, bash, and dash (when installed)', async () => {
  for (const shell of ['sh', 'bash', 'dash']) {
    const which = await runAsync('sh', ['-c', `command -v ${shell}`]);
    if (which.status !== 0) continue;
    execFileSync(shell, ['-n', INSTALLER]);
  }
});

test('non-TTY install prints clean plain ASCII with no ANSI escapes and forwards args', async () => {
  mode = 'ok';
  chunkDelayMs = 0;
  const home = mkHome();
  try {
    const res = await runAsync('sh', [INSTALLER, '--port', '4200', '--no-open'], {
      AIUP_BASE_URL: baseUrl,
      AIUP_HOME: home,
      TERM: 'xterm-256color',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stdout.includes('\x1b['), 'non-TTY stdout must not contain ANSI escape sequences');
    assert.ok(!res.stderr.includes('\x1b['), 'non-TTY stderr must not contain ANSI escape sequences');
    assert.ok(res.stdout.includes('Installing AI User Portal'), res.stdout);
    assert.ok(res.stdout.includes('ok Platform'), res.stdout);
    assert.ok(res.stdout.includes('ok Download'), res.stdout);
    assert.ok(res.stdout.includes('ok Verify'), res.stdout);
    assert.ok(res.stdout.includes('ok Install'), res.stdout);
    assert.ok(res.stdout.includes('ok Check'), res.stdout);
    assert.ok(res.stdout.includes('ADMIN_STARTED:admin --port 4200 --no-open'), res.stdout);
    assert.ok(fs.existsSync(path.join(home, 'bin', 'ai-user-portal')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install with up first sets up without a browser: the arguments go to ai-user-portal up', async () => {
  mode = 'ok';
  chunkDelayMs = 0;
  const home = mkHome();
  try {
    const res = await runAsync('sh', [INSTALLER, 'up', '--creds', 'sa.txt', '--gateway', 'https://gw.example.com/v1', '--yes'], {
      AIUP_BASE_URL: baseUrl,
      AIUP_HOME: home,
      TERM: 'xterm-256color',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('Setting up.'), res.stdout);
    assert.ok(!res.stdout.includes('Starting the admin console'), res.stdout);
    assert.ok(res.stdout.includes('ADMIN_STARTED:up --creds sa.txt --gateway https://gw.example.com/v1 --yes'), res.stdout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('TTY install with NO_COLOR=1 emits no ANSI escapes', async () => {
  mode = 'ok';
  chunkDelayMs = 0;
  const home = mkHome();
  try {
    const res = await runInPty({ AIUP_BASE_URL: baseUrl, AIUP_HOME: home, NO_COLOR: '1' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(!res.stdout.includes('\x1b['), 'NO_COLOR=1 must disable all ANSI escape sequences');
    assert.ok(res.stdout.includes('ok Download'), res.stdout);
    assert.ok(res.stdout.includes('ADMIN_STARTED:'), res.stdout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('TTY install renders branded header, live progress bar, step checkmarks, and restores cursor', async () => {
  mode = 'ok';
  chunkDelayMs = 45;
  const home = mkHome();
  try {
    const res = await runInPty({ AIUP_BASE_URL: baseUrl, AIUP_HOME: home }, ['--no-open']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    // Branded header
    assert.ok(res.stdout.includes('AI User Portal'), 'missing branded header');
    assert.ok(res.stdout.includes('Prisma AIRS AI Gateway'), 'missing subtitle');
    // Progress bar with percentage and 100% completion
    assert.ok(/\d+%/.test(res.stdout), 'missing percentage progress frames');
    assert.ok(res.stdout.includes('100%'), 'missing 100% progress bar frame');
    assert.ok(res.stdout.includes('320 KB / 320 KB'), 'missing transferred/total size display');
    assert.ok(res.stdout.includes('\u2501'), 'missing heavy bar fill glyph');
    // Step completion checkmarks
    assert.ok(res.stdout.includes('\u2713'), 'missing checkmark glyph');
    assert.ok(res.stdout.includes('Ready'), 'missing Ready summary');
    // Cursor hidden during animation and restored before exit
    assert.ok(res.stdout.includes('\x1b[?25l'), 'expected cursor hide during animation');
    assert.ok(res.stdout.includes('\x1b[?25h'), 'expected cursor restore before exit');
    assert.ok(
      res.stdout.lastIndexOf('\x1b[?25h') > res.stdout.lastIndexOf('\x1b[?25l'),
      'cursor restore must come after the last cursor hide',
    );
    assert.ok(res.stdout.includes('ADMIN_STARTED:admin --no-open'), res.stdout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('TTY install handles missing Content-Length with indeterminate pulse bar', async () => {
  mode = 'no-length';
  chunkDelayMs = 40;
  const home = mkHome();
  try {
    const res = await runInPty({ AIUP_BASE_URL: baseUrl, AIUP_HOME: home });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.stdout.includes('Download'), res.stdout);
    assert.ok(res.stdout.includes('100%'), 'final 100% frame should still render');
    assert.ok(res.stdout.includes('\x1b[?25h'), 'cursor must be restored');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('TTY install restores cursor and installs nothing on checksum mismatch', async () => {
  mode = 'bad-sha';
  chunkDelayMs = 0;
  const home = mkHome();
  try {
    const res = await runInPty({ AIUP_BASE_URL: baseUrl, AIUP_HOME: home });
    assert.equal(res.status, 1);
    assert.ok(res.stdout.includes('checksum'), res.stdout);
    assert.ok(res.stdout.includes('\x1b[?25h'), 'cursor must be restored on failure');
    assert.ok(!fs.existsSync(path.join(home, 'bin', 'ai-user-portal')), 'binary must not be installed on checksum mismatch');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('TTY install restores cursor and shows error detail on 404 download failure', async () => {
  mode = '404';
  chunkDelayMs = 0;
  const home = mkHome();
  try {
    const res = await runInPty({ AIUP_BASE_URL: baseUrl, AIUP_HOME: home });
    assert.equal(res.status, 1);
    assert.ok(res.stdout.includes('Could not download'), res.stdout);
    assert.ok(res.stdout.includes('\x1b[?25h'), 'cursor must be restored on 404');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
