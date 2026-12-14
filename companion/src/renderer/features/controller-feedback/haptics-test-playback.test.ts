import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const playbackMock = vi.hoisted(() => ({
  findBridgeAudioOutputId: vi.fn(async (_attempts?: number): Promise<string | null> => 'bridge-sink')
}));

vi.mock('../controller-audio/audio-playback', () => ({
  findBridgeAudioOutputId: playbackMock.findBridgeAudioOutputId
}));

import {
  HAPTICS_TEST_ENDPOINT_UNAVAILABLE_MESSAGE,
  buildHapticsTestChannels,
  hapticsTestAmplitude,
  playHapticsTestPattern
} from './haptics-test-playback';

const PACKET = 512;

describe('buildHapticsTestChannels', () => {
  // Mirrors AudioHelperTestHapticsTests.cs, so both platforms play the same pattern.
  it('writes opposite-phase haptics on channels 3–4 after a silent preroll', () => {
    const channels = buildHapticsTestChannels(100);

    expect(channels).toHaveLength(4);
    channels.forEach((channel) => expect(channel).toHaveLength(44 * PACKET));
    expect(channels[2][0]).toBe(0);
    expect(channels[3][0]).toBe(0);
    expect(channels[2][3 * PACKET]).toBeLessThan(0);
    expect(channels[3][3 * PACKET]).toBeGreaterThan(0);
    expect(channels[2][4 * PACKET]).toBeGreaterThan(0);
    expect(channels[3][4 * PACKET]).toBeLessThan(0);
  });

  it('leaves the speaker channels silent and ends with neutral blocks', () => {
    const [left, right, hapticsLeft, hapticsRight] = buildHapticsTestChannels(100);

    expect(left.every((sample) => sample === 0)).toBe(true);
    expect(right.every((sample) => sample === 0)).toBe(true);
    expect(hapticsLeft.subarray(3 * PACKET, 39 * PACKET).some((sample) => sample !== 0)).toBe(true);
    expect(hapticsLeft.subarray(39 * PACKET).every((sample) => sample === 0)).toBe(true);
    expect(hapticsRight.subarray(39 * PACKET).every((sample) => sample === 0)).toBe(true);
  });

  it('holds each block at one level, the helper amplitude on its 0–127 scale', () => {
    const [, , hapticsLeft] = buildHapticsTestChannels(100);
    const block = hapticsLeft.subarray(3 * PACKET, 4 * PACKET);

    expect(block.every((sample) => sample === block[0])).toBe(true);
    expect(Math.abs(block[0])).toBeCloseTo(72 / 127, 6);
  });

  it('scales with gain, clamps it to 0–200%, and goes silent at zero', () => {
    expect(hapticsTestAmplitude(100)).toBe(72);
    expect(hapticsTestAmplitude(130)).toBe(93);
    expect(hapticsTestAmplitude(200)).toBe(127);
    expect(hapticsTestAmplitude(500)).toBe(127);
    expect(hapticsTestAmplitude(-20)).toBe(0);
    expect(buildHapticsTestChannels(0).every((channel) => channel.every((sample) => sample === 0))).toBe(true);
  });

  it('keeps the block length in time at other sample rates', () => {
    expect(buildHapticsTestChannels(100, 96000)[0]).toHaveLength(44 * 1024);
  });
});

class FakeAudioBuffer {
  readonly channels: Float32Array[];
  constructor(channelCount: number, readonly length: number, readonly sampleRate: number) {
    this.channels = Array.from({ length: channelCount }, () => new Float32Array(length));
  }
  get duration() {
    return this.length / this.sampleRate;
  }
  copyToChannel(samples: Float32Array, channel: number) {
    this.channels[channel].set(samples);
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static maxChannelCount = 4;
  readonly sampleRate: number;
  readonly destination = {
    maxChannelCount: FakeAudioContext.maxChannelCount,
    channelCount: 2,
    channelCountMode: 'max',
    channelInterpretation: 'speakers'
  };
  source: Record<string, unknown> & { buffer?: FakeAudioBuffer; connectedTo?: unknown } = {};
  closed = false;

  constructor(readonly options: { sampleRate: number; sinkId?: string }) {
    this.sampleRate = options.sampleRate;
    FakeAudioContext.instances.push(this);
  }

  createBuffer(channels: number, length: number, sampleRate: number) {
    return new FakeAudioBuffer(channels, length, sampleRate);
  }

  createBufferSource() {
    const listeners: Array<() => void> = [];
    this.source = {
      connect: (target: unknown) => { this.source.connectedTo = target; },
      addEventListener: (_event: string, listener: () => void) => { listeners.push(listener); },
      start: () => { listeners.forEach((listener) => listener()); }
    };
    return this.source;
  }

  async resume() {}

  async close() {
    this.closed = true;
  }
}

describe('playHapticsTestPattern', () => {
  beforeEach(() => {
    FakeAudioContext.instances = [];
    FakeAudioContext.maxChannelCount = 4;
    playbackMock.findBridgeAudioOutputId.mockClear();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('window', { setTimeout, clearTimeout });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('plays the pattern on the bridge output as four discrete channels, then closes', async () => {
    await playHapticsTestPattern(100);

    const [context] = FakeAudioContext.instances;
    expect(context.options).toEqual({ sampleRate: 48000, sinkId: 'bridge-sink' });
    expect(context.destination).toMatchObject({
      channelCount: 4,
      channelCountMode: 'explicit',
      channelInterpretation: 'discrete'
    });
    expect(context.source).toMatchObject({
      channelCount: 4,
      channelCountMode: 'explicit',
      channelInterpretation: 'discrete'
    });
    expect(context.source.connectedTo).toBe(context.destination);
    expect(context.source.buffer?.channels[2][3 * PACKET]).toBeLessThan(0);
    expect(context.closed).toBe(true);
  });

  it('fails with the endpoint guidance when the bridge output is missing', async () => {
    playbackMock.findBridgeAudioOutputId.mockResolvedValueOnce(null);

    await expect(playHapticsTestPattern(100)).rejects.toThrow(HAPTICS_TEST_ENDPOINT_UNAVAILABLE_MESSAGE);
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it('refuses an output with fewer than four channels, and still closes it', async () => {
    FakeAudioContext.maxChannelCount = 2;

    await expect(playHapticsTestPattern(100)).rejects.toThrow("needs the controller's 4-channel audio output; this one has 2.");
    expect(FakeAudioContext.instances[0].closed).toBe(true);
  });
});
