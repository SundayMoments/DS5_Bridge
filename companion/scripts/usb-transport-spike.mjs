#!/usr/bin/env node
// Feasibility check for the macOS/Linux companion transport
// (docs/macos-linux-support-plan.md, Phase 1, step 1).
//
// It finds a DS5 Bridge with the `usb` package (nusb) and talks to its
// vendor interface the same way companion/native/AudioHelper/
// WinUsbBridgeTransport.cs does on Windows:
//   - vendor control IN  0x31 (get report), wValue = report ID, wIndex = interface
//   - vendor control OUT 0x32 (set report)  [not exercised: it changes state]
//   - bulk OUT endpoint 0x07                [claim only, nothing is written]
//
// The `usb` package (like WebUSB) only sends interface-addressed control
// transfers on a claimed interface, so the vendor interface is claimed before
// the reads. It only reads reports, so it leaves the bridge's settings
// unchanged.
//
// Usage: node scripts/usb-transport-spike.mjs [--verbose]

import { usb } from 'usb';

const BRIDGE_IDS = [
  [0x054c, 0x0ce6, 'DualSense persona'],
  [0x054c, 0x0df2, 'DualSense Edge persona'],
  [0x054c, 0x09cc, 'DualShock 4 persona'],
  [0x1209, 0xdb05, 'Xbox 360 persona'],
  [0x1209, 0xdb08, 'bridge-only receiver']
];
const VENDOR_INTERFACE_CLASS = 0xff;
const VENDOR_INTERFACE_SUBCLASS = 0x00;
const BRIDGE_OUT_ENDPOINT = 0x07;
const CONTROL_GET_REPORT = 0x31;
const REPORT_BYTES = 64;
const CONTROL_TIMEOUT_MS = 1000;
const MAGIC = 'DS5B';

const REPORTS = [
  [0x01, 'status'],
  [0x0d, 'device identity']
];

const args = new Set(process.argv.slice(2));
const verbose = args.has('--verbose');

const hex = (value, width = 4) => `0x${value.toString(16).padStart(width, '0')}`;
const dump = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

function describe(device) {
  const id = BRIDGE_IDS.find(([vid, pid]) => vid === device.vendorId && pid === device.productId);
  return `${hex(device.vendorId)}:${hex(device.productId)} "${device.productName ?? '?'}"`
    + ` bus ${device.bus} ports ${device.ports.join('.') || '-'}`
    + (id ? ` [${id[2]}]` : '');
}

/** Returns the bridge's vendor interface number, or null for any other device (such as a real DualSense). */
function findBridgeInterface(device) {
  for (const iface of device.configuration?.interfaces ?? []) {
    for (const alt of iface.alternates) {
      const hasBridgeOut = alt.endpoints.some((ep) => ep.direction === 'out'
        && ep.type === 'bulk'
        && ep.endpointNumber === BRIDGE_OUT_ENDPOINT);
      if (alt.interfaceClass === VENDOR_INTERFACE_CLASS
        && alt.interfaceSubclass === VENDOR_INTERFACE_SUBCLASS
        && hasBridgeOut) {
        return iface.interfaceNumber;
      }
    }
  }
  return null;
}

function printInterfaces(device) {
  for (const iface of device.configuration?.interfaces ?? []) {
    const alt = iface.alternate ?? iface.alternates[0];
    const eps = alt.endpoints.map((ep) => `${ep.type}-${ep.direction} ${ep.endpointNumber}`).join(', ');
    console.log(`    if ${iface.interfaceNumber}: class ${hex(alt.interfaceClass, 2)}/${hex(alt.interfaceSubclass, 2)}`
      + ` "${alt.interfaceName ?? ''}" [${eps}]`);
  }
}

async function readReport(device, interfaceNumber, reportId) {
  const result = await device.controlTransferIn({
    requestType: 'vendor',
    recipient: 'interface',
    request: CONTROL_GET_REPORT,
    value: reportId,
    index: interfaceNumber
  }, REPORT_BYTES, CONTROL_TIMEOUT_MS);
  if (result.status !== 'ok' || !result.data) {
    throw new Error(`control transfer status ${result.status}`);
  }
  return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
}

async function probe(device) {
  console.log(`\nCandidate ${describe(device)}`);
  if (verbose) printInterfaces(device);

  const interfaceNumber = findBridgeInterface(device);
  if (interfaceNumber === null) {
    console.log('  No DS5 Bridge vendor interface: skipping (likely a real controller).');
    return false;
  }
  console.log(`  Vendor interface: ${interfaceNumber}`);

  let ok = true;
  try {
    await device.open();
    console.log('  PASS open()');
  } catch (error) {
    console.log(`  FAIL open(): ${error.message}`);
    if (process.platform === 'linux') {
      console.log('       On Linux this usually means a missing udev rule (see the plan doc).');
    }
    return false;
  }

  try {
    try {
      await device.claimInterface(interfaceNumber);
      console.log(`  PASS claimInterface(${interfaceNumber})`);
    } catch (error) {
      console.log(`  FAIL claimInterface(${interfaceNumber}): ${error.message}`);
      return false;
    }

    for (const [reportId, name] of REPORTS) {
      try {
        const report = await readReport(device, interfaceNumber, reportId);
        const magic = String.fromCharCode(...report.slice(1, 5));
        const valid = report[0] === reportId && magic === MAGIC;
        ok &&= valid;
        console.log(`  ${valid ? 'PASS' : 'FAIL'} get report ${hex(reportId, 2)} (${name}): ${report.length} bytes,`
          + ` id ${hex(report[0], 2)}, magic "${magic}", protocol ${report[5]}.${report[6]}`);
        if (verbose) console.log(`       ${dump(report)}`);
      } catch (error) {
        ok = false;
        console.log(`  FAIL get report ${hex(reportId, 2)} (${name}): ${error.message}`);
      }
    }

    try {
      await device.releaseInterface(interfaceNumber);
      console.log(`  PASS releaseInterface(${interfaceNumber})`);
    } catch (error) {
      ok = false;
      console.log(`  FAIL releaseInterface(${interfaceNumber}): ${error.message}`);
    }
  } finally {
    await device.close().catch(() => {});
  }
  return ok;
}

async function main() {
  console.log(`usb-transport-spike on ${process.platform}/${process.arch}, node ${process.version}`);
  const devices = await usb.getDevices();
  const candidates = devices.filter((device) => BRIDGE_IDS.some(([vid, pid]) => vid === device.vendorId && pid === device.productId));
  console.log(`${devices.length} USB device(s) visible, ${candidates.length} with a bridge VID/PID.`);

  if (candidates.length === 0) {
    console.log('\nNo DS5 Bridge found. Plug the bridge in (any persona) and run this again.');
    process.exitCode = 2;
    return;
  }

  let bridges = 0;
  let passed = 0;
  for (const device of candidates) {
    if (findBridgeInterface(device) !== null) bridges += 1;
    if (await probe(device)) passed += 1;
  }

  console.log(`\nResult: ${passed}/${bridges} bridge(s) passed.`);
  process.exitCode = bridges > 0 && passed === bridges ? 0 : 1;
}

main().catch((error) => {
  console.error(`usb-transport-spike failed: ${error.stack ?? error}`);
  process.exitCode = 1;
});
