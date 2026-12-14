/** Bytes in every companion report, in both directions. */
export const COMPANION_REPORT_LENGTH = 64;

export type CompanionTransportOpenOptions = {
  /** Keep retrying a failed open for this long, for a bridge that is still re-enumerating. */
  retryTimeoutMs?: number;
  retryDelayMs?: number;
  /** A bridge path from the census; without one, the first bridge found is opened. */
  devicePath?: string;
};

/**
 * A channel to the bridge's vendor interface. Get and set report travel as
 * vendor control requests (0x31 and 0x32, addressed to the interface); write
 * sends a report on the bulk OUT endpoint.
 *
 * Events: `close` once the channel is gone (closed here or the bridge left),
 * `error` for a fault outside any request, and `status` for diagnostic text.
 */
export interface CompanionTransport {
  readonly path: string;
  getFeatureReport(reportId: number, length?: number): Promise<number[]>;
  sendFeatureReport(report: ArrayLike<number>): Promise<void>;
  write(report: ArrayLike<number>): Promise<void>;
  close(): void;
  on(event: 'close', listener: () => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'status', listener: (text: string) => void): this;
  removeAllListeners(event?: string): this;
}

/**
 * A request that failed in the USB layer rather than being refused by the
 * bridge: it stopped answering, rebooted (as it does to enter its bootloader),
 * or was unplugged. Callers that expect the bridge to leave treat it as gone.
 */
export class CompanionTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CompanionTransportError';
  }
}

/** Copies a report into exactly {@link COMPANION_REPORT_LENGTH} bytes, or throws. */
export function normalizeCompanionReport(report: ArrayLike<number>): number[] {
  if (report.length !== COMPANION_REPORT_LENGTH) {
    throw new Error(`Expected ${COMPANION_REPORT_LENGTH} report bytes, received ${report.length}.`);
  }
  return Array.from({ length: COMPANION_REPORT_LENGTH }, (_, index) => report[index] & 0xff);
}

/** Calls `attempt` until it succeeds or `retryTimeoutMs` has passed since the first try. */
export async function openWithRetry<T>(
  options: CompanionTransportOpenOptions,
  attempt: () => Promise<T>,
  defaultRetryDelayMs = 50
): Promise<T> {
  const retryTimeoutMs = Math.max(0, options.retryTimeoutMs ?? 0);
  const retryDelayMs = Math.max(1, options.retryDelayMs ?? defaultRetryDelayMs);
  const startedAt = Date.now();
  while (true) {
    try {
      return await attempt();
    } catch (error) {
      const lastError = error instanceof Error ? error : new Error(String(error));
      const elapsedMs = Date.now() - startedAt;
      if (retryTimeoutMs <= 0 || elapsedMs >= retryTimeoutMs) {
        throw lastError;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelayMs, retryTimeoutMs - elapsedMs)));
    }
  }
}
