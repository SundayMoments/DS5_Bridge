#!/usr/bin/env node
// npm installs only this machine's native build of the `usb` package. Packaging
// for another architecture (an Intel Mac app built on Apple Silicon, say) needs
// that architecture's build too, so this fetches the missing ones at the exact
// version the installed `usb` asks for.
//
//   node scripts/fetch-usb-prebuild.mjs <platform> <arch> [<arch>...]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const companionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [platform, ...arches] = process.argv.slice(2);
if (!platform || arches.length === 0) {
  console.error('Usage: node scripts/fetch-usb-prebuild.mjs <platform> <arch> [<arch>...]');
  process.exit(2);
}

const usbPackage = JSON.parse(fs.readFileSync(path.join(companionRoot, 'node_modules', 'usb', 'package.json'), 'utf8'));
const optional = usbPackage.optionalDependencies ?? {};

function packageNameFor(arch) {
  // Linux builds name the C library; the AppImage and .deb target glibc.
  const suffix = platform === 'linux' ? `${arch}-gnu` : platform === 'win32' ? `${arch}-msvc` : arch;
  return `@node-usb/usb-${platform}-${suffix}`;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', shell: process.platform === 'win32' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`);
  }
  return result.stdout.trim();
}

for (const arch of arches) {
  const name = packageNameFor(arch);
  const version = optional[name];
  if (!version) {
    throw new Error(`usb ${usbPackage.version} has no native build named ${name}.`);
  }
  const target = path.join(companionRoot, 'node_modules', ...name.split('/'));
  const installed = path.join(target, 'package.json');
  if (fs.existsSync(installed) && JSON.parse(fs.readFileSync(installed, 'utf8')).version === version) {
    console.log(`${name}@${version} is already installed.`);
    continue;
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-prebuild-'));
  try {
    const tarball = run('npm', ['pack', `${name}@${version}`, '--silent', '--pack-destination', workDir], companionRoot).split(/\r?\n/).at(-1);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    run('tar', ['-xzf', path.join(workDir, tarball), '-C', target, '--strip-components=1'], companionRoot);
    console.log(`Fetched ${name}@${version}.`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
