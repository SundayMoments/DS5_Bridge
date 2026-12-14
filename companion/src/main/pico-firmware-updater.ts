import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { PicoFirmwareActionResult } from '../shared/types';
import { PICO_UNIVERSAL_FLASH_NUKE_SHA256 } from './pico-universal-flash-nuke-hash';

export const PICO_UNIVERSAL_FLASH_NUKE_FILE = 'pico-universal-flash-nuke.uf2';
export const PICO_UNIVERSAL_FLASH_NUKE_SHA256_FILE = `${PICO_UNIVERSAL_FLASH_NUKE_FILE}.sha256`;

const PICO_BOOTLOADER_WAIT_MS = 15000;
const PICO_BOOTLOADER_POLL_MS = 250;

export interface PicoBootloaderDrive {
  root: string;
  info: string;
}

export interface PicoFirmwareUpdateOptions {
  enterBootloader: () => Promise<void>;
  /** Places to look for the drive; by default the platform's mount points, listed afresh on every look. */
  driveRoots?: string[];
  nukeUf2Path?: string;
  nukeUf2Sha256Path?: string;
}

function windowsDriveRoots(): string[] {
  return Array.from({ length: 26 }, (_, index) => `${String.fromCharCode(65 + index)}:\\`);
}

export type DriveRootListing = {
  platform?: NodeJS.Platform;
  username?: string;
  readDirectory?: (directory: string) => Promise<string[]>;
};

/** Where removable drives mount: each folder under these is a candidate drive. */
export function removableMountBases(platform: NodeJS.Platform, username: string): string[] {
  if (platform === 'darwin') return ['/Volumes'];
  if (platform === 'linux') {
    // udisks mounts under /run/media/<user> (Fedora, Arch) or /media/<user>
    // (Debian, Ubuntu); a manual or older mount may sit straight under /media or /mnt.
    return username
      ? [`/run/media/${username}`, `/media/${username}`, '/media', '/mnt']
      : ['/media', '/mnt'];
  }
  return [];
}

/**
 * Lists the places a Pico UF2 drive could be mounted right now. On macOS and
 * Linux the drive only appears once the Pico has rebooted into its
 * bootloader, so this is listed again each time the drive is looked for.
 */
export async function listDefaultDriveRoots(listing: DriveRootListing = {}): Promise<string[]> {
  const platform = listing.platform ?? process.platform;
  if (platform === 'win32') {
    return windowsDriveRoots();
  }
  const readDirectory = listing.readDirectory ?? ((directory: string) => fs.readdir(directory));
  const username = listing.username ?? safeUsername();
  const roots: string[] = [];
  for (const base of removableMountBases(platform, username)) {
    let entries: string[];
    try {
      entries = await readDirectory(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith('.')) roots.push(path.posix.join(base, entry));
    }
  }
  return roots;
}

function safeUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? '';
  }
}

function normalizeDriveRoot(root: string): string {
  return path.resolve(root);
}

function isPicoBootloaderInfo(text: string): boolean {
  return /UF2 Bootloader/i.test(text) && /(RPI-RP2|RP2040|RP2350|Pico|Board-ID)/i.test(text);
}

async function readPicoBootloaderInfo(root: string): Promise<string | null> {
  try {
    const info = await fs.readFile(path.join(root, 'INFO_UF2.TXT'), 'utf8');
    return isPicoBootloaderInfo(info) ? info : null;
  } catch {
    return null;
  }
}

export async function findPicoBootloaderDrive(driveRoots?: string[]): Promise<PicoBootloaderDrive | null> {
  for (const root of driveRoots ?? await listDefaultDriveRoots()) {
    const info = await readPicoBootloaderInfo(root);
    if (info) {
      return { root: normalizeDriveRoot(root), info };
    }
  }
  return null;
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function waitForPicoBootloaderDrive(
  driveRoots?: string[],
  timeoutMs = PICO_BOOTLOADER_WAIT_MS
): Promise<PicoBootloaderDrive | null> {
  const deadline = Date.now() + timeoutMs;
  do {
    const drive = await findPicoBootloaderDrive(driveRoots);
    if (drive) {
      return drive;
    }
    await wait(PICO_BOOTLOADER_POLL_MS);
  } while (Date.now() < deadline);
  return null;
}

async function ensurePicoBootloaderDrive(options: PicoFirmwareUpdateOptions): Promise<PicoBootloaderDrive> {
  const mountedDrive = await findPicoBootloaderDrive(options.driveRoots);
  if (mountedDrive) {
    return mountedDrive;
  }

  await options.enterBootloader();
  const drive = await waitForPicoBootloaderDrive(options.driveRoots);
  if (!drive) {
    throw new Error('Pico UF2 bootloader drive was not found. Hold BOOTSEL while plugging in the Pico, then try again.');
  }
  return drive;
}

async function assertUf2File(sourcePath: string): Promise<void> {
  if (path.extname(sourcePath).toLowerCase() !== '.uf2') {
    throw new Error('Choose a .uf2 firmware file.');
  }
  const stat = await fs.stat(sourcePath);
  if (!stat.isFile()) {
    throw new Error('Choose a .uf2 firmware file.');
  }
}

// Writes the bytes rather than copying the file: a macOS copy can carry
// extended attributes, which a FAT drive stores as extra "._" files.
async function copyUf2ToDrive(sourcePath: string, drive: PicoBootloaderDrive): Promise<string> {
  return copyUf2BytesToDrive(sourcePath, await readUf2File(sourcePath), drive);
}

async function readUf2File(sourcePath: string): Promise<Buffer> {
  await assertUf2File(sourcePath);
  return fs.readFile(sourcePath);
}

async function copyUf2BytesToDrive(sourcePath: string, bytes: Buffer, drive: PicoBootloaderDrive): Promise<string> {
  const targetPath = path.join(drive.root, path.basename(sourcePath));
  await fs.writeFile(targetPath, bytes);
  return targetPath;
}

function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readSha256Manifest(sha256Path: string): Promise<string> {
  const manifest = await fs.readFile(sha256Path, 'utf8');
  const expected = manifest.match(/\b[a-fA-F0-9]{64}\b/)?.[0]?.toLowerCase();
  if (!expected) {
    throw new Error('Pico flash nuke SHA-256 manifest is invalid.');
  }
  return expected;
}

function embeddedNukeSha256(): string {
  const expected = PICO_UNIVERSAL_FLASH_NUKE_SHA256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('Embedded Pico flash nuke SHA-256 is invalid.');
  }
  return expected;
}

async function verifyNukeUf2Sha256(sourcePath: string, sha256Path?: string): Promise<Buffer> {
  if (!sha256Path) {
    throw new Error('Pico flash nuke SHA-256 manifest is missing. Run tools\\build-pico-universal-flash-nuke.ps1 from the repository root.');
  }

  const expected = embeddedNukeSha256();
  const manifestHash = await readSha256Manifest(sha256Path);
  if (manifestHash !== expected) {
    throw new Error('Pico flash nuke SHA-256 manifest does not match the embedded app hash.');
  }

  const bytes = await readUf2File(sourcePath);
  const actual = sha256Bytes(bytes);
  if (actual !== expected) {
    throw new Error('Pico flash nuke UF2 failed SHA-256 verification.');
  }
  return bytes;
}

export async function mountPicoBootloaderDrive(
  options: PicoFirmwareUpdateOptions
): Promise<PicoFirmwareActionResult> {
  const alreadyMounted = await findPicoBootloaderDrive(options.driveRoots);
  if (alreadyMounted) {
    return {
      ok: true,
      action: 'mount',
      driveRoot: alreadyMounted.root,
      message: `Pico bootloader is already mounted at ${alreadyMounted.root}.`
    };
  }

  await options.enterBootloader();
  const drive = await waitForPicoBootloaderDrive(options.driveRoots);
  if (!drive) {
    throw new Error('Pico UF2 bootloader drive was not found. Hold BOOTSEL while plugging in the Pico, then try again.');
  }
  return {
    ok: true,
    action: 'mount',
    driveRoot: drive.root,
    message: `Pico bootloader mounted at ${drive.root}.`
  };
}

export async function flashPicoFirmwareUf2(
  sourcePath: string,
  options: PicoFirmwareUpdateOptions
): Promise<PicoFirmwareActionResult> {
  const drive = await ensurePicoBootloaderDrive(options);
  const targetPath = await copyUf2ToDrive(sourcePath, drive);
  return {
    ok: true,
    action: 'flash',
    driveRoot: drive.root,
    sourcePath,
    targetPath,
    message: `Copied ${path.basename(sourcePath)} to ${drive.root}. The Pico should reboot automatically.`
  };
}

export async function nukePicoFlash(
  options: PicoFirmwareUpdateOptions
): Promise<PicoFirmwareActionResult> {
  if (!options.nukeUf2Path) {
    throw new Error('Pico flash nuke UF2 is missing. Run tools\\build-pico-universal-flash-nuke.ps1 from the repository root.');
  }
  const sourcePath = options.nukeUf2Path;
  const verifiedBytes = await verifyNukeUf2Sha256(sourcePath, options.nukeUf2Sha256Path);
  const drive = await ensurePicoBootloaderDrive(options);
  const targetPath = await copyUf2BytesToDrive(sourcePath, verifiedBytes, drive);
  return {
    ok: true,
    action: 'nuke',
    driveRoot: drive.root,
    sourcePath,
    targetPath,
    message: `Copied ${PICO_UNIVERSAL_FLASH_NUKE_FILE} to ${drive.root}. Wait for the Pico to remount, then flash firmware.`
  };
}
