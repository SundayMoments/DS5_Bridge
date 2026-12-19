import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nukeFixture = vi.hoisted(() => ({
  bytes: Buffer.from([1, 2, 3]),
  sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81'
}));

vi.mock('./pico-universal-flash-nuke-hash', () => ({
  PICO_UNIVERSAL_FLASH_NUKE_SHA256: nukeFixture.sha256
}));

import {
  PICO_UNIVERSAL_FLASH_NUKE_FILE,
  PICO_UNIVERSAL_FLASH_NUKE_SHA256_FILE,
  findPicoBootloaderDrive,
  flashPicoFirmwareUf2,
  listDefaultDriveRoots,
  removableMountBases,
  mountPicoBootloaderDrive,
  nukePicoFlash
} from './pico-firmware-updater';

const tempRoots: string[] = [];
const ORIGINAL_PLATFORM = process.platform;

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ds5-pico-'));
  tempRoots.push(dir);
  return dir;
}

function writeBootloaderInfo(root: string): void {
  writeFileSync(path.join(root, 'INFO_UF2.TXT'), 'UF2 Bootloader\nBoard-ID: RP2350\n', 'utf8');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

describe('Pico firmware updater', () => {
  it('finds a mounted Pico UF2 bootloader drive by INFO_UF2.TXT', async () => {
    const emptyDrive = tempDir();
    const picoDrive = tempDir();
    writeBootloaderInfo(picoDrive);

    const drive = await findPicoBootloaderDrive([emptyDrive, picoDrive]);

    expect(drive?.root).toBe(path.resolve(picoDrive));
    expect(drive?.info).toContain('RP2350');
  });

  it('asks firmware to enter BOOTSEL mode before waiting for the drive', async () => {
    const picoDrive = tempDir();
    let enterBootloaderCalled = false;

    const result = await mountPicoBootloaderDrive({
      driveRoots: [picoDrive],
      enterBootloader: async () => {
        enterBootloaderCalled = true;
        writeBootloaderInfo(picoDrive);
      }
    });

    expect(enterBootloaderCalled).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.driveRoot).toBe(path.resolve(picoDrive));
  });

  it('lists the macOS volumes and the Linux removable mounts as candidate drives', async () => {
    const directories: Record<string, string[]> = {
      '/Volumes': ['Macintosh HD', 'RP2350', '.Trashes'],
      '/run/media/pat': ['RPI-RP2'],
      '/media/pat': ['RP2350'],
      '/media': ['pat', 'cdrom']
    };
    const readDirectory = async (directory: string) => {
      const entries = directories[directory];
      if (!entries) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return entries;
    };

    expect(await listDefaultDriveRoots({ platform: 'darwin', username: 'pat', readDirectory }))
      .toEqual(['/Volumes/Macintosh HD', '/Volumes/RP2350']);
    expect(await listDefaultDriveRoots({ platform: 'linux', username: 'pat', readDirectory }))
      .toEqual(['/run/media/pat/RPI-RP2', '/media/pat/RP2350', '/media/pat', '/media/cdrom']);
    expect(await listDefaultDriveRoots({ platform: 'win32' })).toHaveLength(26);
    expect((await listDefaultDriveRoots({ platform: 'win32' }))[2]).toBe('C:\\');
  });

  it('only looks straight under /media and /mnt on Linux without a user name', () => {
    expect(removableMountBases('linux', '')).toEqual(['/media', '/mnt']);
    expect(removableMountBases('freebsd', 'pat')).toEqual([]);
  });

  it('looks for a drive that mounts while it waits, listing the mount points again each time', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      let mounted = false;
      const readdir = vi.spyOn(fsPromises, 'readdir').mockImplementation((async (directory: unknown) => (
        directory === '/Volumes' && mounted ? ['RP2350'] : []
      )) as unknown as typeof fsPromises.readdir);
      const realReadFile = fsPromises.readFile;
      vi.spyOn(fsPromises, 'readFile').mockImplementation((async (file: unknown, options: unknown) => (
        file === path.join('/Volumes/RP2350', 'INFO_UF2.TXT')
          ? 'UF2 Bootloader v1.0\nModel: Raspberry Pi RP2350\nBoard-ID: RP2350\n'
          : realReadFile(file as string, options as BufferEncoding)
      )) as unknown as typeof fsPromises.readFile);

      const result = await mountPicoBootloaderDrive({
        enterBootloader: async () => {
          setTimeout(() => { mounted = true; }, 300);
        }
      });

      expect(result.driveRoot).toBe(path.resolve('/Volumes/RP2350'));
      expect(readdir.mock.calls.length).toBeGreaterThan(2);
    } finally {
      Object.defineProperty(process, 'platform', { value: ORIGINAL_PLATFORM, configurable: true });
    }
  });

  it('copies a selected UF2 to the mounted Pico drive', async () => {
    const picoDrive = tempDir();
    const firmwareDir = tempDir();
    const sourcePath = path.join(firmwareDir, 'ds5-bridge.uf2');
    writeBootloaderInfo(picoDrive);
    writeFileSync(sourcePath, 'firmware');

    const result = await flashPicoFirmwareUf2(sourcePath, {
      driveRoots: [picoDrive],
      enterBootloader: async () => undefined
    });

    expect(result.ok).toBe(true);
    expect(result.targetPath).toBe(path.join(path.resolve(picoDrive), 'ds5-bridge.uf2'));
    expect(readFileSync(result.targetPath!, 'utf8')).toBe('firmware');
    // Only the UF2 itself lands on the drive: no "._" metadata files.
    expect(readdirSync(picoDrive).sort()).toEqual(['INFO_UF2.TXT', 'ds5-bridge.uf2']);
  });

  it('copies the bundled Pico Universal Flash Nuke when nuking', async () => {
    const picoDrive = tempDir();
    const nukeDir = tempDir();
    const nukePath = path.join(nukeDir, PICO_UNIVERSAL_FLASH_NUKE_FILE);
    const nukeSha256Path = path.join(nukeDir, PICO_UNIVERSAL_FLASH_NUKE_SHA256_FILE);
    writeBootloaderInfo(picoDrive);
    writeFileSync(nukePath, nukeFixture.bytes);
    writeFileSync(nukeSha256Path, `${nukeFixture.sha256}  ${PICO_UNIVERSAL_FLASH_NUKE_FILE}\n`);

    const result = await nukePicoFlash({
      driveRoots: [picoDrive],
      enterBootloader: async () => undefined,
      nukeUf2Path: nukePath,
      nukeUf2Sha256Path: nukeSha256Path
    });

    expect(result.ok).toBe(true);
    expect(result.action).toBe('nuke');
    expect(readFileSync(result.targetPath!)).toEqual(nukeFixture.bytes);
  });

  it('fails nuke when the bundled UF2 SHA-256 manifest is missing', async () => {
    const picoDrive = tempDir();
    const nukeDir = tempDir();
    const nukePath = path.join(nukeDir, PICO_UNIVERSAL_FLASH_NUKE_FILE);
    writeBootloaderInfo(picoDrive);
    writeFileSync(nukePath, nukeFixture.bytes);

    await expect(nukePicoFlash({
      driveRoots: [picoDrive],
      enterBootloader: async () => undefined,
      nukeUf2Path: nukePath
    })).rejects.toThrow('SHA-256 manifest is missing');
  });

  it('fails nuke when the SHA-256 manifest does not match the embedded app hash', async () => {
    const picoDrive = tempDir();
    const nukeDir = tempDir();
    const nukePath = path.join(nukeDir, PICO_UNIVERSAL_FLASH_NUKE_FILE);
    const nukeSha256Path = path.join(nukeDir, PICO_UNIVERSAL_FLASH_NUKE_SHA256_FILE);
    writeBootloaderInfo(picoDrive);
    writeFileSync(nukePath, nukeFixture.bytes);
    writeFileSync(nukeSha256Path, `${sha256(Buffer.from([4, 5, 6]))}  ${PICO_UNIVERSAL_FLASH_NUKE_FILE}\n`);

    await expect(nukePicoFlash({
      driveRoots: [picoDrive],
      enterBootloader: async () => undefined,
      nukeUf2Path: nukePath,
      nukeUf2Sha256Path: nukeSha256Path
    })).rejects.toThrow('does not match the embedded app hash');
  });

  it('fails nuke when the UF2 does not match the embedded app hash', async () => {
    const picoDrive = tempDir();
    const nukeDir = tempDir();
    const nukePath = path.join(nukeDir, PICO_UNIVERSAL_FLASH_NUKE_FILE);
    const nukeSha256Path = path.join(nukeDir, PICO_UNIVERSAL_FLASH_NUKE_SHA256_FILE);
    writeBootloaderInfo(picoDrive);
    writeFileSync(nukePath, Buffer.from([4, 5, 6]));
    writeFileSync(nukeSha256Path, `${nukeFixture.sha256}  ${PICO_UNIVERSAL_FLASH_NUKE_FILE}\n`);

    await expect(nukePicoFlash({
      driveRoots: [picoDrive],
      enterBootloader: async () => undefined,
      nukeUf2Path: nukePath,
      nukeUf2Sha256Path: nukeSha256Path
    })).rejects.toThrow('failed SHA-256 verification');
  });

  it('fails nuke without a locally built UF2 path', async () => {
    await expect(nukePicoFlash({
      driveRoots: [tempDir()],
      enterBootloader: async () => undefined
    })).rejects.toThrow('Pico flash nuke UF2 is missing');
  });
});
