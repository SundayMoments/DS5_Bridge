const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const appPackage = require('../package.json');

function gitValue(repoDir, args, fallback = 'unknown') {
  try {
    return execSync(`git ${args}`, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim() || fallback;
  } catch {
    return fallback;
  }
}

function sourceNotice(repoDir) {
  const commit = gitValue(repoDir, 'rev-parse HEAD');
  const dirty = gitValue(repoDir, 'status --porcelain', '') ? 'yes' : 'no';
  return [
    'DS5 Bridge source code:',
    'https://github.com/SundayMoments/DS5_Bridge',
    '',
    `This binary release corresponds to commit: ${commit}`,
    `Working tree dirty at build time: ${dirty}`,
    '',
    'License:',
    'GNU Affero General Public License v3.0 only',
    'See LICENSE and NOTICE.'
  ].join('\n') + '\n';
}

exports.default = async function afterPack(context) {
  const repoDir = path.resolve(__dirname, '..', '..');
  const platform = context.electronPlatformName;
  // Beside the executable on Windows and Linux; inside the bundle on macOS,
  // where only the .app ships in the disk image.
  const noticeDir = platform === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : context.appOutDir;

  fs.copyFileSync(path.join(repoDir, 'LICENSE'), path.join(noticeDir, 'LICENSE'));
  fs.copyFileSync(path.join(repoDir, 'NOTICE'), path.join(noticeDir, 'NOTICE'));
  fs.writeFileSync(path.join(noticeDir, 'SOURCE.txt'), sourceNotice(repoDir), 'utf8');

  if (platform !== 'win32') {
    return;
  }
  const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const appIcon = path.join(repoDir, 'assets', 'controllers', 'ds5-bridge_app-icon-tile.ico');
  const { rcedit } = require('rcedit');
  await rcedit(exePath, {
    icon: appIcon,
    'file-version': appPackage.version,
    'product-version': appPackage.version,
    'version-string': {
      FileDescription: 'DS5 Bridge Companion',
      InternalName: 'DS5 Bridge',
      OriginalFilename: 'DS5 Bridge.exe',
      ProductName: 'DS5 Bridge'
    }
  });
};
