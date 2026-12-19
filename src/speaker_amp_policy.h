#ifndef DS5_BRIDGE_SPEAKER_AMP_POLICY_H
#define DS5_BRIDGE_SPEAKER_AMP_POLICY_H

#include <cstdint>

#include "dualsense_output.h"

namespace ds5::speaker_amp {

// The speaker volume and preamp gain a game last set in its own output
// reports. Over Bluetooth the bridge, not the game, opens the speaker route,
// so Auto speaker gain replays these in every route report it sends.
struct HostSpeakerAmp {
    bool volume_valid = false;
    uint8_t volume = 0;
    bool control2_valid = false;
    uint8_t control2 = 0;
};

struct SpeakerAmpConfig {
    // The game owns the speaker volume and preamp gain, as over USB.
    bool gain_auto = false;
    // The app's Speaker Gain level, used while gain_auto is off.
    uint8_t manual_gain = 4;
    // The controller's speaker stays silent; audio plays only through
    // headphones plugged into the controller.
    bool headphones_only = false;
};

enum class SpeakerRoute : uint8_t {
    Closed,
    Speaker,
    Headphones,
    // The speaker leg of a headset re-arm, sent just before Headphones.
    HeadphonesPrimer,
};

// Headphones Only sends speaker audio only while headphones are plugged into
// the controller. Without them nothing is sent for its speaker to play; the
// zero amp volume in render_speaker_route covers reports already on their way.
constexpr bool speaker_audio_allowed(bool headphones_only, bool headset_plugged) {
    return !headphones_only || headset_plugged;
}

inline uint8_t normalize_manual_gain(uint8_t gain) {
    return gain < 1 ? 1 : (gain > 7 ? 7 : gain);
}

inline bool note_host_speaker_amp(HostSpeakerAmp &host, uint8_t const *payload, uint16_t len) {
    using namespace ds5::output;
    if (payload == nullptr || len <= kValidFlag1Offset) {
        return false;
    }

    bool noted = false;
    if ((payload[kValidFlag0Offset] & kFlag0SpeakerVolumeEnable) != 0 && len > kSpeakerVolumeOffset) {
        host.volume_valid = true;
        host.volume = payload[kSpeakerVolumeOffset];
        noted = true;
    }
    if ((payload[kValidFlag1Offset] & kFlag1AudioControl2Enable) != 0 && len > kAudioControl2Offset) {
        host.control2_valid = true;
        host.control2 = payload[kAudioControl2Offset];
        noted = true;
    }
    return noted;
}

// Fills the audio fields of a route report the bridge sends itself. The
// output path stays the bridge's: it picks the Bluetooth stream (speaker or
// headset) that the audio packets carry.
inline void render_speaker_route(
    uint8_t *payload,
    uint16_t len,
    SpeakerRoute route,
    SpeakerAmpConfig const &config,
    HostSpeakerAmp const &host
) {
    using namespace ds5::output;
    if (payload == nullptr || len <= kAudioControl2Offset) {
        return;
    }

    payload[kValidFlag0Offset] |= kFlag0AudioControlEnable;
    payload[kAudioControlOffset] = kAudioFlagsOutputPathHeadphones;
    if (route == SpeakerRoute::Closed) {
        return;
    }

    if (route == SpeakerRoute::Headphones) {
        payload[kValidFlag0Offset] |= kFlag0HeadphoneVolumeEnable;
        payload[kHeadphoneVolumeOffset] = kHeadphoneVolumeMax;
        if (config.headphones_only) {
            // The headphone path already mutes the speaker; a zero amp volume
            // keeps it silent even if a later route report leaves it open.
            payload[kValidFlag0Offset] |= kFlag0SpeakerVolumeEnable;
            payload[kSpeakerVolumeOffset] = 0;
        }
        return;
    }

    payload[kValidFlag0Offset] |= kFlag0SpeakerVolumeEnable;
    payload[kAudioControlOffset] = kAudioFlagsOutputPathSpeaker;
    if (config.headphones_only) {
        // The speaker never plays: not on the speaker route, which stays open
        // only until the audio path closes it, and not as a blip from the
        // re-arm primer, which still toggles the route.
        payload[kSpeakerVolumeOffset] = 0;
        return;
    }

    if (!config.gain_auto) {
        payload[kSpeakerVolumeOffset] = kSpeakerVolumeMax;
        payload[kValidFlag1Offset] |= kFlag1AudioControl2Enable;
        payload[kAudioControl2Offset] = normalize_manual_gain(config.manual_gain);
        return;
    }

    // The controller's default speaker volume is too low to hear, so until a
    // game sets one, use the full volume every driver sets. Until a game sets
    // a preamp gain, leave the controller's own, as a wired controller does.
    payload[kSpeakerVolumeOffset] = host.volume_valid ? host.volume : kSpeakerVolumeMax;
    if (host.control2_valid) {
        payload[kValidFlag1Offset] |= kFlag1AudioControl2Enable;
        payload[kAudioControl2Offset] = host.control2;
    }
}

} // namespace ds5::speaker_amp

#endif // DS5_BRIDGE_SPEAKER_AMP_POLICY_H
