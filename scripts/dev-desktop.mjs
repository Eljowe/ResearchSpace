#!/usr/bin/env node
/**
 * dev-desktop.mjs — start `npm run tauri dev` only when the strict Vite port is free.
 *
 * Vite runs with `strictPort: true` on 5173, so a browser dev server left open in
 * another terminal makes `npm run tauri dev` die mid-boot with "Port 5173 is
 * already in use". This guard fails first, with an actionable message, and also
 * puts the cargo bin directory on PATH for terminals opened before Rust was
 * installed.
 *
 * Run via the VS Code task "researchSpace: dev desktop", or directly:
 *
 *   node scripts/dev-desktop.mjs                # probe, then spawn tauri dev
 *   node scripts/dev-desktop.mjs --check-only   # probe only, never spawns
 *   node scripts/dev-desktop.mjs --spawn-check  # resolve npm + print its version only
 *   DEV_PORT=5305 node scripts/dev-desktop.mjs --check-only
 *
 * Exit codes: 0 port free (and the child exited 0, if spawned), 2 port busy,
 * 1 when --spawn-check cannot run npm, otherwise the child's exit code.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import net from 'node:net';

const DEFAULT_PORT = 5173;
const BUSY_EXIT_CODE = 2;
const PROBE_TIMEOUT_MS = 2000;
// Vite binds IPv6 loopback only on this machine, so probing 127.0.0.1 alone
// would report a held port as free. Either stack answering means busy.
const PROBE_HOSTS = ['127.0.0.1', '::1'];

/** The port from DEV_PORT, or 5173 when it is unset or not a usable port. */
function resolvePort(raw) {
  const port = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

/** True when something accepts TCP connections on <host>:<port>. */
function probeHost(host, port) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const finish = (busy) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(busy);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false));
  });
}

/** True when any loopback stack accepts connections on <port>. */
async function isPortBusy(port) {
  const results = await Promise.all(PROBE_HOSTS.map((host) => probeHost(host, port)));
  return results.some(Boolean);
}

/**
 * npm next to the running node is the one that matches it; fall back to the
 * bare Windows name (version-manager shims) only when that file is absent.
 */
function resolveNpmCommand() {
  if (process.platform !== 'win32') return 'npm';
  const besideNode = path.join(path.dirname(process.execPath), 'npm.cmd');
  return existsSync(besideNode) ? besideNode : 'npm.cmd';
}

/**
 * The child environment with ONE case-normalized PATH: node's own directory,
 * then cargo's bin, then the inherited PATH. VS Code runs tasks with a leaner
 * environment, and Windows PATH key casing varies (`Path`, `PATH`), so the
 * variants are deleted before `PATH` is set once.
 */
function envForChild() {
  const env = { ...process.env };
  const home = env.USERPROFILE ?? env.HOME ?? homedir();
  const cargoBin = path.join(home, '.cargo', 'bin');

  if (process.platform !== 'win32') {
    env.PATH = `${cargoBin}${path.delimiter}${env.PATH ?? ''}`;
    return env;
  }

  const pathKey = Object.keys(env).find((name) => name.toLowerCase() === 'path');
  const inherited = pathKey ? (env[pathKey] ?? '') : '';
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === 'path') delete env[name];
  }
  env.PATH = [path.dirname(process.execPath), cargoBin, inherited]
    .filter((entry) => entry.length > 0)
    .join(path.delimiter);
  return env;
}

/**
 * The command string, environment and shell flag used for every npm child, so
 * --spawn-check exercises exactly what the tauri task will run. A path with
 * spaces is quoted because `shell: true` hands the string to cmd.exe.
 */
function npmInvocation() {
  const command = resolveNpmCommand();
  const spaced = process.platform === 'win32' && command.includes(' ');
  return {
    command: spaced ? `"${command}"` : command,
    env: envForChild(),
    shell: process.platform === 'win32',
  };
}

function reportBusy(port) {
  const lines = [
    `Port ${port} is already in use (something is listening on 127.0.0.1 or ::1).`,
    'Most likely the browser dev server (`npm run dev`), which is the same strict port.',
    'Close that terminal, or run the VS Code task "researchSpace: dev stop servers".',
    '`npm run tauri dev` was NOT started.',
  ];
  console.error(lines.join('\n'));
}

function startTauriDev() {
  const invocation = npmInvocation();
  const child = spawn(invocation.command, ['run', 'tauri', 'dev'], {
    stdio: 'inherit',
    shell: invocation.shell,
    env: invocation.env,
  });
  child.once('error', (error) => {
    console.error(`Could not start \`npm run tauri dev\`: ${error.message}`);
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

/** Resolve npm exactly as the tauri task does, print its version, start nothing. */
function runSpawnCheck() {
  const invocation = npmInvocation();
  console.log(`npm command: ${invocation.command}`);
  const result = spawnSync(invocation.command, ['--version'], {
    env: invocation.env,
    shell: invocation.shell,
    encoding: 'utf8',
  });
  if (result.error) {
    console.error(`npm did not run: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  const version = (result.stdout ?? '').trim().split(/\r?\n/u).pop() ?? '';
  if (version.length > 0) console.log(`npm version: ${version}`);
  const stderr = (result.stderr ?? '').trim();
  if (stderr.length > 0) console.error(stderr);
  process.exitCode = result.status === 0 && version.length > 0 ? 0 : 1;
}

async function main() {
  // A diagnostic must not be gated on the port: it checks npm resolution only.
  if (process.argv.includes('--spawn-check')) {
    runSpawnCheck();
    return;
  }

  const port = resolvePort(process.env.DEV_PORT);
  const checkOnly = process.argv.includes('--check-only');

  if (await isPortBusy(port)) {
    reportBusy(port);
    process.exitCode = BUSY_EXIT_CODE;
    return;
  }

  if (checkOnly) {
    console.log(`Port ${port} is free on the loopback interfaces.`);
    return;
  }

  startTauriDev();
}

await main();
