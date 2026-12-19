# macOS and Linux Support Plan

## Goal

Run the DS5 Bridge companion app on macOS (Apple Silicon and Intel) and Linux
(x64) against the same firmware, without changing behavior on Windows.

## Status

Phase 1 is done. The sections after this one are the plan as first written,
kept as the design record; this list says what was built and where it departs
from that plan.

- **Transport** (`usb-companion-transport.ts`, `open-companion-transport.ts`).
  The `usb` package from version 3 is built on the Rust `nusb` library, not
  libusb, and has a WebUSB-style API: the transport uses its
  `nativeControlTransferIn/Out` and `nativeTransferOut` calls. Interface
  control transfers fail with "invalid state" until the interface is claimed,
  so the transport claims it when it opens and holds it until it closes. A
  failure in the USB layer is a `CompanionTransportError`, so a bridge that
  reboots into its bootloader mid-request counts as the expected transport
  loss, as WinUSB's errors do. Verified on an Apple Silicon Mac.
- **Census** (`usb-bridge-census.ts`). A HID device is matched to its USB
  device by port: on macOS through the IOHIDDevice `LocationID` from `ioreg`,
  and on Linux through the hidraw sysfs path. A bridge's identity is
  `usb-port:<bus>-<ports>` unless it reports a 16-digit serial.
- **Capabilities** (`src/shared/platform-capabilities.ts`, not `src/main`). One
  function serves the main process and the renderer; the preload only exposes
  `process.platform`, since a sandboxed preload cannot import it. The speaker
  and haptics tests do not need the helper: the renderer plays them through
  Web Audio on the bridge's output device.
- **BOOTSEL drive.** The mount points are listed again on every poll, because
  the drive only appears once the Pico has rebooted. Flash writes the UF2's
  bytes, not a file copy, so macOS adds no `._` files to the drive.
- **Electron shell.** `titleBarStyle: 'hidden'` with the traffic lights placed
  in the 40 px window bar (`hiddenInset` sits lower). Launch at login uses a
  LaunchAgent on macOS as well as XDG autostart on Linux (`login-item.ts`):
  on macOS `setLoginItemSettings` takes no arguments, so it cannot pass
  `--start-in-tray`.
  A SIGTERM-initiated quit stalled once `before-quit` deferred it, so the app
  exits 3 s after its shutdown finishes if it is still running.
- **Packaging and CI.** `scripts/windows-only.mjs` replaces the planned
  `build-native.mjs`, and `tools/build-pico-universal-flash-nuke.mjs` replaces
  the PowerShell builder on every OS. Mac builds are ad-hoc signed
  (`mac.identity: "-"`).
- **Verified on an Apple Silicon Mac with a bridge:** status, lighting,
  switching between the DualSense, Edge and DualShock 4 personas, Mount and
  Flash, and the packaged app from CI.
- **Still to verify:** the Linux app and packages on real hardware (only CI and
  unit tests cover Linux), an Intel Mac, and the new translations.

## Current state

### Firmware: already OS-neutral

The bridge enumerates as a standard composite USB device:

- a class-compliant UAC1 speaker with 4 channels (channels 3–4 carry haptics)
  and a headset microphone;
- a DualSense, DualSense Edge, or DualShock 4 HID gamepad;
- a boot keyboard;
- a vendor interface (class `0xFF`) that the companion app uses:
  - interface 5 in controller personas, interface 1 in bridge-only mode
    (`src/host_bridge.h`);
  - vendor control request `0x31` (get report, IN) and `0x32` (set report,
    OUT), addressed to that interface (`wIndex`), with 64-byte reports;
  - bulk OUT endpoint `0x07` for 64-byte output reports
    (`src/usb_descriptors.c`, `tud_vendor_control_xfer_cb`).

The MS OS 2.0 / BOS descriptors only tell Windows to bind WinUSB to the vendor
interface. macOS and Linux ignore them, and the interface stays free for
user-space USB access. Speaker, microphone, and gamepad work through each OS's class drivers.

The Xbox 360 persona (`1209:DB05`, XUSB `0xFF/0x5D/0x01`) depends on the
Windows XUSB driver and will not appear as a gamepad on macOS. It probably
won't on Linux either, because `xpad` matches it by vendor list.

### Companion app: Windows-only

- **All bridge I/O goes through `AudioHelper.exe`.** This is a .NET helper
  that targets `net9.0-windows10.0.19041.0` and uses WinUSB, SetupAPI, and
  cfgmgr32. Electron starts it as `--companion-transport` and
  `--bridge-device-server` and talks to it in NDJSON over stdio
  (`companion/src/main/winusb-companion-transport.ts`,
  `bridge-census-client.ts`). Without it the app can't read status or change
  any setting. `node-hid` is only used to list devices.
- **BOOTSEL drive discovery** only scans `A:\`–`Z:\`
  (`companion/src/main/pico-firmware-updater.ts`).
- **Packaging and CI are Windows-only**: NSIS installer, `HID-win32-x64`
  prebuilds only, PowerShell build scripts, and `windows-latest` runners.
- **These features call Windows APIs directly:**
  - WASAPI loopback for audio-reactive haptics;
  - the per-app audio session list;
  - setting the default endpoint through `IPolicyConfig`;
  - `SendInput` for chord keys;
  - the Wake-on-LAN adapter list and readiness checks (iphlpapi, powrprof,
    wevtapi, registry);
  - the PnP device-repair script;
  - toast notification and `.lnk` registration.

## Design decisions

1. **Use the Node `usb` package (built on `nusb`) to reach the bridge on
   macOS and Linux.** It ships prebuilt N-API binaries for both platforms and adds no
   second runtime. Windows keeps its existing WinUSB helper, so the Windows
   code paths do not change.
2. **Ship in two phases.** Phase 1 delivers the core app and hides features
   that only exist on Windows. Phase 2 adds audio-reactive haptics, chord keys,
   and Wake PC for each platform.

## Phase 1: core app on macOS and Linux

### 1. Companion transport abstraction (critical path)

- **Interface.** Add a `CompanionTransport` interface
  (`companion/src/main/companion-transport.ts`) based on the public surface of
  `WinUsbCompanionTransport`:
  - `path`;
  - `getFeatureReport(reportId)`, `sendFeatureReport(report)`, `write(report)`,
    `close()`;
  - `close` and `status` events.

  `WinUsbCompanionTransport` implements it unchanged.
- **`usb` package transport.** Add `usb-companion-transport.ts`:
  - **Discovery.** Look for VID/PIDs `054C:0CE6`, `054C:0DF2`, `054C:09CC`,
    `1209:DB05`, and `1209:DB08`. Accept a device only if it also has a vendor
    interface (class `0xFF`, subclass `0x00`) with OUT endpoint `0x07`. This
    tells the bridge apart from a real DualSense connected by USB, which has
    the same VID/PID.
  - **Get report:** `controlTransfer(0xC1, 0x31, reportId, ifnum, 64)`.
  - **Set report:** `controlTransfer(0x41, 0x32, report[0], ifnum, report)`.
    The bytes must match `companion/native/AudioHelper/WinUsbBridgeTransport.cs`.
  - **Write:** claim the vendor interface, then call
    `endpoint(0x07).transfer(report)` with a 35 ms timeout and one retry, as the
    WinUSB helper does.
  - **Detach:** on a `usb` `detach` event, emit `close`. The existing reopen
    and persona-switch logic in `bridge-service.ts` then works as it does on
    Windows.
  - **Path format:** `usb:vid_XXXX&pid_YYYY:<bus>-<ports>`. Including
    `vid_…&pid_…` keeps `HOST_PERSONA_USB_IDS` / `pathShowsOtherHostPersona`
    working without changes.
- **Factory.** Add `createCompanionTransport()`, which returns WinUSB on
  `win32` and the `usb` package everywhere else. `bridge-service.ts` uses the interface
  type and the factory.
- **Bridge census.** Add `usb-bridge-census.ts`, which builds the same
  `BridgeCensus` shape (`parseBridgeCensus` in `audio-helper.ts`) from
  `usb.getDeviceList()` and `node-hid`. `bridge-census-client.ts` picks the
  implementation by platform.
  - **Known gap:** controller personas expose no USB serial, so a bridge's
    identity follows its physical USB port; on Windows it follows ContainerId.
    This only affects users with more than one bridge.
- **Linux permissions.** Ship `packaging/linux/70-ds5-bridge.rules` with
  `SUBSYSTEM=="usb"` matches for the IDs above and `TAG+="uaccess"`.
  - The `.deb` installs the rule.
  - The README documents a one-line install for the AppImage.
  - When opening fails with a permission error, show a clear "install the
    udev rule" message.
- **macOS spike first.** Before building anything else, confirm three things
  while macOS's HID and audio drivers hold interfaces 0–4:
  - `open()` succeeds;
  - interface-recipient control transfers work;
  - `claimInterface(5)` succeeds.

### 2. Platform capabilities: never start the helper off Windows

- **Capability module.** Add `companion/src/main/platform-capabilities.ts`
  with these flags, each true only on `win32` for now:
  - `deviceRepair`;
  - `systemAudioHaptics`;
  - `appAudioSessions`;
  - `keyboardChords`;
  - `defaultEndpointSwitch`;
  - `wakeOnLanAdapters`;
  - `wakeOnLanReadiness`;
  - `xboxPersona`.

  Expose the flags to the renderer through the preload API.
- **Guards.** Check the flags before every helper call:
  - in `audio-helper.ts`: the haptics engine, session monitor, mic keepalive,
    test tone and test haptics, and default render endpoint;
  - `keyboard-input-helper.ts`;
  - `wake-on-lan-targets.ts` and `wake-on-lan-readiness.ts`;
  - `repairWindowsDeviceCache`.
- **UI.** Hide or disable the matching controls:
  - Emergency Device Repair;
  - the Audio Haptics page and its app sources;
  - keyboard and media chord actions (controller actions stay, because the
    firmware applies them);
  - the Wake-on-LAN readiness checklist;
  - the Xbox persona, with a note that macOS and Linux have no Xbox 360
    driver.
- **Speaker test tone.** Play it from the renderer through the existing
  `setSinkId` playback path. Check that the endpoint-name matching in
  `audio-endpoint-matching.ts` recognizes the CoreAudio and PipeWire device
  names, and add names if it doesn't.

### 3. BOOTSEL / UF2 drive discovery

Give `pico-firmware-updater.ts` default roots for each platform:

- **macOS:** every entry under `/Volumes`.
- **Linux:** `/media/$USER`, `/run/media/$USER`, and `/media`.

The `INFO_UF2.TXT` check already works on any OS. Add unit tests with
injected `driveRoots`.

### 4. Electron shell (`main.ts`)

- **Window chrome.** On macOS, use `titleBarStyle: 'hiddenInset'` with the
  traffic-light buttons and hide the custom minimize/close buttons. Linux
  keeps the existing frameless chrome.
- **Application menu.** On macOS, add a minimal menu with standard roles
  (About, Hide, Quit, Edit). Without it, `Menu.setApplicationMenu(null)` drops
  Cmd+Q, Cmd+C, and Cmd+V.
- **Tray and dock.**
  - Use a template tray image on macOS.
  - Handle `app.on('activate')`.
  - Hide the dock icon in tray-only mode.
- **Launch at startup.**
  - macOS: use `setLoginItemSettings({ openAtLogin, openAsHidden })`, and use
    `wasOpenedAsHidden` to decide whether to start in the tray.
  - Linux: write an XDG autostart entry
    (`~/.config/autostart/ds5-bridge.desktop`) with `--start-in-tray`.
- **Windows-only setup.** AppUserModelId, toast activator, and `.lnk`
  registration stay behind their existing `win32` guards.
- **Wording.** Make user-facing strings OS-neutral, for example "Start in the
  tray when Windows starts", then regenerate the localization master.

### 5. Build, packaging, and CI

- **npm scripts.**
  - `build` publishes the .NET helper only on Windows, through a small
    `scripts/build-native.mjs`.
  - `test:native` is skipped off Windows.
  - `build:firmware-tools` runs through Node or `pwsh` on every OS.
  - Add `installer:mac` (`dmg`, `zip`; arm64 and x64) and `installer:linux`
    (`AppImage`, `deb`; x64).
- **electron-builder.**
  - Add `mac` and `linux` targets. Generate the `.icns` icon from the existing
    PNG.
  - Move the Windows-only `extraResources` (AudioHelper, device cleanup
    script) under `win`.
  - Bundle the `node-hid` and `usb` prebuilds for every platform, with `*.node`
    files in `asarUnpack`.
  - Make `electron-builder-after-pack.cjs` run its rcedit step on Windows
    only.
  - Leave the Windows installer invariants
    (`check-installer-upgrade-config.mjs`) unchanged.
- **macOS signing.** Start with unsigned or ad-hoc builds, and document
  Gatekeeper's right-click **Open**. Notarization needs an Apple Developer ID
  and can come later through CI secrets.
- **CI.**
  - `companion.yml` runs on `windows-latest`, `macos-latest`, and
    `ubuntu-latest`, skipping the .NET steps off Windows.
  - `release.yml` gains macOS and Linux jobs that upload `.dmg`, `.zip`,
    `.AppImage`, and `.deb` files. The Windows job does not change.
- **Docs.**
  - `README.md`: platform badge, requirements, a macOS/Linux quick start
    (including copying the UF2 and the udev rule), and the list of
    Windows-only features.
  - `docs/development.md`: build steps for macOS and Linux.

## Phase 2: platform features

1. **Chord keys.**
   - **Preferred approach:** have the firmware's existing boot-keyboard
     interface type the keys. Mute-key actions already send HID usage codes
     this way. One implementation then works on every OS and needs no
     Accessibility permission. It needs:
     - a companion command that taps arbitrary HID usages;
     - a table mapping virtual-key codes to HID usages;
     - a Consumer Control collection for media keys. This changes a
       descriptor, so it needs a firmware release.
   - **Fallback:** CGEvent on macOS (requires the Accessibility permission),
     and uinput or ydotool on Linux.
2. **Audio-reactive haptics.** Write a small helper for each platform that
   speaks the existing `--source render-loopback --haptics-only` stdio
   protocol, so `SystemAudioHapticsEngine` does not change.
   - **macOS:** a Swift helper using Core Audio process taps (macOS 14.2 or
     later). Process taps cover both the system mix and individual apps,
     which also makes the per-app session list possible. The helper writes the
     haptic envelope into channels 3–4 of the bridge's output device.
   - **Linux:** capture from the PipeWire/PulseAudio monitor source and write
     to channels 3–4.
   - On both platforms, port the haptics DSP from
     `companion/native/AudioHelper/Program.cs` (filter, envelope, gate,
     soft-clip) along with its tests.
3. **Wake PC.**
   - **Adapters:** list them from `os.networkInterfaces()` through the
     existing `WakeOnLanTargetsPort`.
   - **Readiness:** check `pmset -g` (`womp`) on macOS and
     `ethtool <iface>` (`Wake-on: g`) on Linux, with guidance text for each
     platform.
4. **Default output on persona switch.**
   - macOS: `kAudioHardwarePropertyDefaultOutputDevice`, set from the Swift
     helper.
   - Linux: `pactl set-default-sink`.

## Verification

1. **Unit tests** (`npm run test:companion` on all three CI runners):
   - the `usb` package transport against a mocked `usb` module: exact
     bmRequestType, bRequest, wValue, and wIndex values; 64-byte lengths;
     the bridge is chosen over a real DualSense with the same VID/PID;
   - the census shape;
   - the BOOTSEL roots for each platform;
   - that no helper process is spawned when `process.platform !== 'win32'`.
2. **macOS, with a Pico 2 W on the release firmware:**
   - Overview shows the bridge, firmware version, battery, and signal.
   - Lightbar, trigger, and remap changes take effect on the controller.
   - Switching between the DualSense, Edge, and DS4 personas reconnects.
   - The controller appears in Game Controllers settings.
   - The speaker test tone plays on the controller, and the mic appears.
   - Mount, Flash, and Nuke find the drive under `/Volumes`.
   - The `.dmg` installs, launches at login, starts in the tray, and quits
     with Cmd+Q.
3. **Linux (Ubuntu 24.04 or Fedora, physical USB):**
   - Run the same flow with both the `.deb` and the AppImage.
   - Without the udev rule, the access error is clear. With it, the app works
     as a normal user.
4. **Windows regression:**
   - `npm test` passes on `windows-latest`.
   - The NSIS installer still upgrades an existing 2.0.1 install.
