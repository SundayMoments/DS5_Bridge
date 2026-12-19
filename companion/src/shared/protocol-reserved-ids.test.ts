import { describe, expect, it } from 'vitest';
import {
  COMMAND_ID,
  LINUX_FORK_RESERVED_ID_FIRST,
  LINUX_FORK_RESERVED_ID_LAST,
  REPORT_ID
} from './protocol';

function idsInLinuxForkRange(ids: Record<string, number>): string[] {
  return Object.entries(ids)
    .filter(([, id]) => id >= LINUX_FORK_RESERVED_ID_FIRST && id <= LINUX_FORK_RESERVED_ID_LAST)
    .map(([name, id]) => `${name}=0x${id.toString(16)}`);
}

// The Linux fork owns 0x60-0x6F for its own commands and detects its
// firmware with GET report 0x60 (GitHub #166).
describe('IDs reserved for the Linux fork', () => {
  it('covers 0x60-0x6F', () => {
    expect(LINUX_FORK_RESERVED_ID_FIRST).toBe(0x60);
    expect(LINUX_FORK_RESERVED_ID_LAST).toBe(0x6f);
  });

  it('allocates no command ID in the reserved range', () => {
    expect(idsInLinuxForkRange(COMMAND_ID)).toEqual([]);
  });

  it('allocates no report ID in the reserved range', () => {
    expect(idsInLinuxForkRange(REPORT_ID)).toEqual([]);
  });
});
