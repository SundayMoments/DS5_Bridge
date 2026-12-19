# Pico Universal Flash Nuke

This is a repo-owned fork of the small Pico Universal Flash Nuke utility by
Phil Howard / Gadgetoid. It builds a no-flash SRAM UF2 for RP2040 and RP2350,
then concatenates both UF2 files into one universal nuke image.

The generated artifact used by the companion app is:

```text
companion/firmware/pico-universal-flash-nuke.uf2
```

Build it on Windows, macOS or Linux from the repository root with:

```sh
node tools/build-pico-universal-flash-nuke.mjs
```

or from `companion` with `npm run build:firmware-tools`. It needs CMake, Ninja,
the Arm GNU toolchain and `PICO_SDK_PATH`, as the firmware build does.

The fork is included under the BSD-3-Clause license in `LICENSE`.
