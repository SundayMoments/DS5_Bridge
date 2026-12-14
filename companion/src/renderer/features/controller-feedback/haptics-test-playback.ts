// Plays the HD haptics test pattern into channels 3 and 4 of the bridge's
// 4-channel audio output, which drive the controller's actuators. This is the
// same pattern the Windows audio helper plays (AudioHelperTestHaptics in
// native/AudioHelper/Program.cs); the renderer plays it on platforms without
// that helper.
import { findBridgeAudioOutputId } from '../controller-audio/audio-playback';
import { TEST_SPEAKER_ENDPOINT_ATTEMPTS } from '../controller-audio/model';

export const HAPTICS_TEST_SAMPLE_RATE = 48000;
/** Frames per bridge input block, the unit the pattern switches polarity on. */
const FRAMES_PER_PACKET = 512;
const PREROLL_PACKET_COUNT = 3;
const PACKET_COUNT = 36;
const NEUTRAL_PACKET_COUNT = 5;
const BASE_AMPLITUDE = 72;
const MAX_GAIN_PERCENT = 200;
const BRIDGE_OUTPUT_CHANNELS = 4;
/** Extra time the playback may take beyond the pattern before it counts as stuck. */
const PLAYBACK_GRACE_MS = 2000;

export const HAPTICS_TEST_ENDPOINT_UNAVAILABLE_MESSAGE =
  'The controller audio endpoint is unavailable. Close any games using the controller and try again.';
export const HAPTICS_TEST_FAILED_MESSAGE =
  'Haptics test failed. Close any games using the controller and try again. If it still fails, reconnect the controller.';

/** The pattern's amplitude for a gain, on the helper's 0–127 scale. */
export function hapticsTestAmplitude(gainPercent: number): number {
  const gain = Math.min(MAX_GAIN_PERCENT, Math.max(0, Math.round(gainPercent)));
  return Math.min(127, Math.floor((BASE_AMPLITUDE * gain * 100) / 10000));
}

/**
 * Builds the four output channels: silent speaker channels 1–2, and a square
 * wave on channels 3–4 in opposite phase that flips every packet, between
 * silent preroll and neutral tail packets.
 */
export function buildHapticsTestChannels(
  gainPercent: number,
  sampleRate = HAPTICS_TEST_SAMPLE_RATE
): Float32Array<ArrayBuffer>[] {
  const framesPerPacket = Math.max(1, Math.round((sampleRate * FRAMES_PER_PACKET) / HAPTICS_TEST_SAMPLE_RATE));
  const totalFrames = (PREROLL_PACKET_COUNT + PACKET_COUNT + NEUTRAL_PACKET_COUNT) * framesPerPacket;
  const channels = Array.from({ length: BRIDGE_OUTPUT_CHANNELS }, () => new Float32Array(totalFrames));
  const amplitude = hapticsTestAmplitude(gainPercent) / 127;
  if (amplitude <= 0) {
    return channels;
  }
  for (let packet = 0; packet < PACKET_COUNT; packet += 1) {
    const positivePhase = ((PACKET_COUNT - packet) & 1) !== 0;
    const left = positivePhase ? amplitude : -amplitude;
    const start = (PREROLL_PACKET_COUNT + packet) * framesPerPacket;
    channels[2].fill(left, start, start + framesPerPacket);
    channels[3].fill(-left, start, start + framesPerPacket);
  }
  return channels;
}

type SinkAudioContextOptions = AudioContextOptions & { sinkId?: string };

/** Plays the haptics test pattern on the bridge's audio output. */
export async function playHapticsTestPattern(gainPercent: number): Promise<void> {
  const sinkId = await findBridgeAudioOutputId(TEST_SPEAKER_ENDPOINT_ATTEMPTS);
  if (!sinkId) {
    throw new Error(HAPTICS_TEST_ENDPOINT_UNAVAILABLE_MESSAGE);
  }

  let context: AudioContext;
  try {
    context = new AudioContext({ sampleRate: HAPTICS_TEST_SAMPLE_RATE, sinkId } as SinkAudioContextOptions);
  } catch {
    throw new Error(HAPTICS_TEST_ENDPOINT_UNAVAILABLE_MESSAGE);
  }

  try {
    const destination = context.destination;
    if (destination.maxChannelCount < BRIDGE_OUTPUT_CHANNELS) {
      throw new Error(
        `Haptics test needs the controller's 4-channel audio output; this one has ${destination.maxChannelCount}.`
      );
    }
    // Discrete channels: the pattern must reach channels 3–4 as written, not
    // be up- or down-mixed into the speaker channels.
    destination.channelCount = BRIDGE_OUTPUT_CHANNELS;
    destination.channelCountMode = 'explicit';
    destination.channelInterpretation = 'discrete';

    const channels = buildHapticsTestChannels(gainPercent, context.sampleRate);
    const buffer = context.createBuffer(BRIDGE_OUTPUT_CHANNELS, channels[0].length, context.sampleRate);
    channels.forEach((samples, index) => buffer.copyToChannel(samples, index));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.channelCount = BRIDGE_OUTPUT_CHANNELS;
    source.channelCountMode = 'explicit';
    source.channelInterpretation = 'discrete';
    source.connect(destination);

    await context.resume();
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(
        () => reject(new Error(HAPTICS_TEST_FAILED_MESSAGE)),
        buffer.duration * 1000 + PLAYBACK_GRACE_MS
      );
      source.addEventListener('ended', () => {
        window.clearTimeout(timeout);
        resolve();
      }, { once: true });
      source.start();
    });
  } finally {
    await context.close().catch(() => undefined);
  }
}
