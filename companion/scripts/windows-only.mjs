#!/usr/bin/env node
// Runs an npm script on Windows and skips it elsewhere: the audio helper is a
// .NET Windows app, so its build and tests mean nothing on macOS or Linux.
//
//   node scripts/windows-only.mjs <npm script>

import { spawnSync } from 'node:child_process';

const script = process.argv[2];
if (!script) {
  console.error('Usage: node scripts/windows-only.mjs <npm script>');
  process.exit(2);
}
if (process.platform !== 'win32') {
  console.log(`Skipping ${script}: it only runs on Windows.`);
  process.exit(0);
}
const result = spawnSync('npm', ['run', script], { stdio: 'inherit', shell: true });
process.exit(result.status ?? 1);
