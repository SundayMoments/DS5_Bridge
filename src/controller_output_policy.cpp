#include "controller_output_policy.h"

#include "dualsense_output.h"

#if __has_include("pico.h")
#include "pico.h"
#else
#define __not_in_flash_func(name) name
#endif

using namespace ds5::output;

namespace {

uint16_t classic_rumble_gain_percent = 100;
bool classic_rumble_v1_enabled = false;
bool audio_haptics_replace_requested = false;
bool audio_haptics_replace_producer_active = false;
uint32_t audio_haptics_replace_producer_last_frame_us = 0;
bool speaker_gain_auto = false;
bool headphones_only = false;
ds5::speaker_amp::HostSpeakerAmp host_speaker_amp{};

bool audio_haptics_replace_active() {
    return audio_haptics_replace_requested && audio_haptics_replace_producer_active;
}

bool host_output_writes_lightbar_color(uint8_t const *payload, uint16_t len) {
    return payload != nullptr
        && len > kLightbarBlueOffset
        && (payload[kValidFlag1Offset] & kFlag1LightbarControlEnable) != 0;
}

} // namespace

void controller_output_policy_set_classic_rumble_gain(uint16_t gain_percent) {
    classic_rumble_gain_percent = gain_percent > 500 ? 500 : gain_percent;
}

uint16_t controller_output_policy_classic_rumble_gain() {
    return classic_rumble_gain_percent;
}

void controller_output_policy_set_classic_rumble_v1_enabled(bool enabled) {
    classic_rumble_v1_enabled = enabled;
}

bool controller_output_policy_classic_rumble_v1_enabled() {
    return classic_rumble_v1_enabled;
}

void controller_output_policy_set_audio_haptics_replace_requested(bool requested) {
    audio_haptics_replace_requested = requested;
}

// Called per producer frame from the SRAM USB audio path.
bool __not_in_flash_func(controller_output_policy_note_audio_haptics_producer_frame)(uint32_t now_us) {
    const bool activated = !audio_haptics_replace_producer_active;
    audio_haptics_replace_producer_active = true;
    audio_haptics_replace_producer_last_frame_us = now_us;
    return activated;
}

bool controller_output_policy_poll_audio_haptics_producer(uint32_t now_us) {
    if (
        !audio_haptics_replace_producer_active
        || static_cast<uint32_t>(
            now_us - audio_haptics_replace_producer_last_frame_us
        ) < kAudioHapticsProducerLeaseTimeoutUs
    ) {
        return false;
    }
    controller_output_policy_reset_audio_haptics_producer();
    return true;
}

void controller_output_policy_reset_audio_haptics_producer() {
    audio_haptics_replace_producer_active = false;
    audio_haptics_replace_producer_last_frame_us = 0;
}

bool __not_in_flash_func(controller_output_policy_audio_haptics_replace_active)() {
    return audio_haptics_replace_active();
}

uint8_t controller_output_policy_scale_classic_rumble_byte(uint8_t value) {
    const uint32_t scaled = static_cast<uint32_t>(value) * classic_rumble_gain_percent;
    return static_cast<uint8_t>(scaled >= 25500 ? 255 : (scaled + 50) / 100);
}

bool controller_output_policy_apply_classic_rumble_gain_payload(uint8_t *payload, uint16_t len) {
    if (payload == nullptr || len <= kMotorLeftOffset) {
        return false;
    }

    const uint8_t flag0 = payload[kValidFlag0Offset];
    const uint8_t flag2 = len > kValidFlag2Offset ? payload[kValidFlag2Offset] : 0;
    const bool has_motor_values = (payload[kMotorRightOffset] | payload[kMotorLeftOffset]) != 0;
    const bool has_rumble = (flag0 & (
        kFlag0CompatibleVibration
        | kFlag0HapticsSelect
    )) != 0 || (flag2 & (
        kFlag2EnableImprovedRumbleEmulation
        | kFlag2UseRumbleNotHaptics2
    )) != 0 || has_motor_values;
    if (!has_rumble) {
        return false;
    }

    const uint8_t right = payload[kMotorRightOffset];
    const uint8_t left = payload[kMotorLeftOffset];
    if (audio_haptics_replace_active()) {
        // Replace makes live Audio Haptics the only actuator owner: strip the
        // rumble mode flags and motors and leave every other field to the host.
        bool changed = false;
        const uint8_t next_flag0 = static_cast<uint8_t>(
            flag0 & static_cast<uint8_t>(~(
                kFlag0CompatibleVibration | kFlag0HapticsSelect
            ))
        );
        if (payload[kValidFlag0Offset] != next_flag0) {
            payload[kValidFlag0Offset] = next_flag0;
            changed = true;
        }
        if (len > kValidFlag2Offset) {
            const uint8_t next_flag2 = static_cast<uint8_t>(
                flag2 & static_cast<uint8_t>(~(
                    kFlag2EnableImprovedRumbleEmulation | kFlag2UseRumbleNotHaptics2
                ))
            );
            if (payload[kValidFlag2Offset] != next_flag2) {
                payload[kValidFlag2Offset] = next_flag2;
                changed = true;
            }
        }
        if (right != 0) {
            payload[kMotorRightOffset] = 0;
            changed = true;
        }
        if (left != 0) {
            payload[kMotorLeftOffset] = 0;
            changed = true;
        }
        return changed;
    }

    payload[kMotorRightOffset] = controller_output_policy_scale_classic_rumble_byte(right);
    payload[kMotorLeftOffset] = controller_output_policy_scale_classic_rumble_byte(left);
    return payload[kMotorRightOffset] != right || payload[kMotorLeftOffset] != left;
}

bool controller_output_policy_render_classic_rumble_payload(
    uint8_t *payload,
    uint16_t len,
    uint8_t right,
    uint8_t left
) {
    if (payload == nullptr || len <= kMotorLeftOffset) {
        return false;
    }

    payload[kValidFlag0Offset] = static_cast<uint8_t>(
        (payload[kValidFlag0Offset] & static_cast<uint8_t>(~(
            kFlag0CompatibleVibration | kFlag0HapticsSelect
        )))
    );
    if (len > kValidFlag2Offset) {
        payload[kValidFlag2Offset] = static_cast<uint8_t>(
            payload[kValidFlag2Offset] & static_cast<uint8_t>(~(
                kFlag2EnableImprovedRumbleEmulation | kFlag2UseRumbleNotHaptics2
            ))
        );
    }

    payload[kMotorRightOffset] = right;
    payload[kMotorLeftOffset] = left;
    if ((right | left) == 0) {
        // HAPTICS_SELECT with zero motors stops classic rumble but leaves the
        // controller in rumble-emulation mode, which silences later actuator
        // audio. COMPATIBLE_VIBRATION without HAPTICS_SELECT is the DualSense
        // transition that stops rumble and returns ownership to audio haptics.
        payload[kValidFlag0Offset] = static_cast<uint8_t>(
            payload[kValidFlag0Offset] | kFlag0CompatibleVibration
        );
        return true;
    }

    payload[kValidFlag0Offset] = static_cast<uint8_t>(
        payload[kValidFlag0Offset] | kFlag0HapticsSelect
    );

    if (classic_rumble_v1_enabled) {
        payload[kValidFlag0Offset] = static_cast<uint8_t>(
            payload[kValidFlag0Offset] | kFlag0CompatibleVibration
        );
    } else if (len > kValidFlag2Offset) {
        payload[kValidFlag2Offset] = static_cast<uint8_t>(
            payload[kValidFlag2Offset]
            | kFlag2EnableImprovedRumbleEmulation
        );
    }

    return true;
}

bool controller_output_policy_normalize_classic_rumble_stop_payload(
    uint8_t *payload,
    uint16_t len,
    bool audio_haptics_session_active
) {
    if (
        !audio_haptics_session_active
        || payload == nullptr
        || len <= kMotorLeftOffset
    ) {
        return false;
    }

    const uint8_t flag0 = payload[kValidFlag0Offset];
    const uint8_t flag2 = len > kValidFlag2Offset ? payload[kValidFlag2Offset] : 0;
    const bool classic_rumble_selected = (flag0 & kFlag0HapticsSelect) != 0
        || (flag2 & kFlag2UseRumbleNotHaptics2) != 0;
    if (
        !classic_rumble_selected
        || (payload[kMotorRightOffset] | payload[kMotorLeftOffset]) != 0
    ) {
        return false;
    }

    // Classic rumble and actuator audio are mutually exclusive controller
    // modes. A game's zero-motor stop can leave the controller in rumble mode,
    // so hand ownership back only while Audio Haptics is actually active.
    payload[kValidFlag0Offset] = static_cast<uint8_t>(
        (flag0 | kFlag0CompatibleVibration)
        & static_cast<uint8_t>(~kFlag0HapticsSelect)
    );
    if (len > kValidFlag2Offset) {
        payload[kValidFlag2Offset] = static_cast<uint8_t>(
            flag2 & static_cast<uint8_t>(~(
                kFlag2EnableImprovedRumbleEmulation | kFlag2UseRumbleNotHaptics2
            ))
        );
    }
    return true;
}

void controller_output_policy_set_speaker_gain_auto(bool enabled) {
    speaker_gain_auto = enabled;
}

bool controller_output_policy_speaker_gain_auto() {
    return speaker_gain_auto;
}

void controller_output_policy_set_headphones_only(bool enabled) {
    headphones_only = enabled;
}

bool controller_output_policy_headphones_only() {
    return headphones_only;
}

void controller_output_policy_note_host_speaker_amp(uint8_t const *payload, uint16_t len) {
    (void)ds5::speaker_amp::note_host_speaker_amp(host_speaker_amp, payload, len);
}

ds5::speaker_amp::HostSpeakerAmp controller_output_policy_host_speaker_amp() {
    return host_speaker_amp;
}

void controller_output_policy_reset_host_speaker_amp() {
    host_speaker_amp = {};
}

bool controller_output_policy_sanitize_host_speaker_amp_payload(uint8_t *payload, uint16_t len) {
    if (payload == nullptr || len < kCommonPayloadSize) {
        return false;
    }

    bool changed = false;

    // The headphone volume and output path stay the bridge's in every mode:
    // the path picks the Bluetooth stream the bridge's audio packets carry.
    // Auto speaker gain hands the game the speaker amp, as over USB, unless
    // Headphones Only holds the speaker at zero.
    const bool host_owns_speaker_amp = speaker_gain_auto && !headphones_only;
    const uint8_t owned_flag0 = static_cast<uint8_t>(
        kFlag0HeadphoneVolumeEnable
        | kFlag0AudioControlEnable
        | (host_owns_speaker_amp ? 0 : kFlag0SpeakerVolumeEnable)
    );
    const uint8_t owned_flag1 = host_owns_speaker_amp ? 0 : kFlag1AudioControl2Enable;
    const uint8_t original_flag0 = payload[kValidFlag0Offset];
    const uint8_t original_flag1 = payload[kValidFlag1Offset];
    const bool host_speaker_volume = host_owns_speaker_amp
        && (original_flag0 & kFlag0SpeakerVolumeEnable) != 0;
    const uint8_t next_flag0 = original_flag0 & static_cast<uint8_t>(~owned_flag0);
    if (payload[kValidFlag0Offset] != next_flag0) {
        payload[kValidFlag0Offset] = next_flag0;
        changed = true;
    }

    const uint8_t next_flag1 = original_flag1 & static_cast<uint8_t>(~owned_flag1);
    if (payload[kValidFlag1Offset] != next_flag1) {
        payload[kValidFlag1Offset] = next_flag1;
        changed = true;
    }

    if (original_flag0 & (
        kFlag0HeadphoneVolumeEnable
        | kFlag0SpeakerVolumeEnable
        | kFlag0AudioControlEnable
    )) {
        if (payload[kHeadphoneVolumeOffset] != 0) {
            payload[kHeadphoneVolumeOffset] = 0;
            changed = true;
        }
        if (!host_speaker_volume && payload[kSpeakerVolumeOffset] != 0) {
            payload[kSpeakerVolumeOffset] = 0;
            changed = true;
        }
    }
    if (original_flag0 & kFlag0AudioControlEnable) {
        if (payload[kAudioControlOffset] != 0) {
            payload[kAudioControlOffset] = 0;
            changed = true;
        }
    }
    if (original_flag1 & owned_flag1) {
        if (payload[kAudioControl2Offset] != 0) {
            payload[kAudioControl2Offset] = 0;
            changed = true;
        }
    }

    return changed;
}

bool controller_output_policy_sanitize_host_speaker_amp_report(uint8_t *report, uint16_t len) {
    uint8_t *payload = nullptr;
    uint16_t payload_len = 0;
    if (!bt_report_payload(report, len, payload, payload_len)) {
        return false;
    }
    if (report[0] != kBtOutputReportId || report[2] != kBtOutputTag) {
        return false;
    }

    return controller_output_policy_sanitize_host_speaker_amp_payload(payload, payload_len);
}

bool controller_output_policy_sanitize_host_mic_payload(uint8_t *payload, uint16_t len) {
    if (payload == nullptr || len < kCommonPayloadSize) {
        return false;
    }

    bool changed = false;
    const uint8_t original_flag0 = payload[kValidFlag0Offset];
    const uint8_t original_flag1 = payload[kValidFlag1Offset];
    const uint8_t next_flag0 = original_flag0 & static_cast<uint8_t>(~kFlag0MicVolumeEnable);
    uint8_t next_flag1 = original_flag1 & static_cast<uint8_t>(~kFlag1MicMuteLedControlEnable);
    const bool original_power_save_control = (original_flag1 & kFlag1PowerSaveControlEnable) != 0;
    const uint8_t next_power_save_control = original_power_save_control
        ? static_cast<uint8_t>(payload[kPowerSaveControlOffset] & ~kPowerSaveControlMicMute)
        : payload[kPowerSaveControlOffset];
    if (original_power_save_control && next_power_save_control == 0) {
        next_flag1 &= static_cast<uint8_t>(~kFlag1PowerSaveControlEnable);
    }

    if (payload[kValidFlag0Offset] != next_flag0) {
        payload[kValidFlag0Offset] = next_flag0;
        changed = true;
    }
    if (payload[kValidFlag1Offset] != next_flag1) {
        payload[kValidFlag1Offset] = next_flag1;
        changed = true;
    }
    if ((original_flag0 & kFlag0MicVolumeEnable) && payload[kMicVolumeOffset] != 0) {
        payload[kMicVolumeOffset] = 0;
        changed = true;
    }
    if ((original_flag1 & kFlag1MicMuteLedControlEnable) && payload[kMuteLedOffset] != 0) {
        payload[kMuteLedOffset] = 0;
        changed = true;
    }
    if (original_power_save_control && payload[kPowerSaveControlOffset] != next_power_save_control) {
        payload[kPowerSaveControlOffset] = next_power_save_control;
        changed = true;
    }

    return changed;
}

bool controller_output_policy_sanitize_host_mic_report(uint8_t *report, uint16_t len) {
    uint8_t *payload = nullptr;
    uint16_t payload_len = 0;
    if (!bt_report_payload(report, len, payload, payload_len)) {
        return false;
    }
    if (report[0] != kBtOutputReportId || report[2] != kBtOutputTag) {
        return false;
    }

    return controller_output_policy_sanitize_host_mic_payload(payload, payload_len);
}

bool controller_output_policy_sanitize_host_lightbar_payload(
    uint8_t *payload,
    uint16_t len,
    bool lightbar_override
) {
    bool changed = false;

    if (lightbar_override && len > kValidFlag1Offset) {
        const uint8_t sanitized = payload[kValidFlag1Offset] & static_cast<uint8_t>(~kHostLedControlMask);
        if (payload[kValidFlag1Offset] != sanitized) {
            payload[kValidFlag1Offset] = sanitized;
            changed = true;
        }
    }

    if (lightbar_override && len > kValidFlag2Offset) {
        const uint8_t sanitized = payload[kValidFlag2Offset] & static_cast<uint8_t>(~kHostLightbarSetupMask);
        if (payload[kValidFlag2Offset] != sanitized) {
            payload[kValidFlag2Offset] = sanitized;
            changed = true;
        }
    }

    return changed;
}

// Restoring the saved color is for a lightbar the game released or blanked.
// Player indicator changes leave the game's lightbar color alone; counting
// them overwrote a game's color 250 ms after it turned the player LEDs off.
bool controller_output_policy_host_output_clears_lightbar(uint8_t const *payload, uint16_t len) {
    if (payload == nullptr || len <= kValidFlag1Offset) {
        return false;
    }

    const bool releases_leds = (payload[kValidFlag1Offset] & kFlag1ReleaseLeds) != 0;
    const bool clears_lightbar = (payload[kValidFlag1Offset] & kFlag1LightbarControlEnable) != 0
        && len > kLightbarBlueOffset
        && payload[kLightbarRedOffset] == 0
        && payload[kLightbarGreenOffset] == 0
        && payload[kLightbarBlueOffset] == 0;

    return releases_leds || clears_lightbar;
}

bool controller_output_policy_host_output_sets_lightbar(uint8_t const *payload, uint16_t len) {
    if (payload == nullptr || len <= kLightbarBlueOffset) {
        return false;
    }

    const uint8_t flags = payload[kValidFlag1Offset];
    return (flags & kFlag1LightbarControlEnable) != 0
        && (flags & kFlag1ReleaseLeds) == 0
        && (payload[kLightbarRedOffset] | payload[kLightbarGreenOffset] | payload[kLightbarBlueOffset]) != 0;
}

// The brightness setting dims a game's color the same way it dims the
// bridge's own (GitHub #178); before, a game's color always went out at full.
bool controller_output_policy_scale_host_lightbar_payload(
    uint8_t *payload,
    uint16_t len,
    uint8_t brightness_percent
) {
    if (brightness_percent >= 100 || !host_output_writes_lightbar_color(payload, len)) {
        return false;
    }

    bool changed = false;
    for (uint8_t offset = kLightbarRedOffset; offset <= kLightbarBlueOffset; offset++) {
        const uint8_t scaled = scaled_percent(payload[offset], brightness_percent);
        if (payload[offset] != scaled) {
            payload[offset] = scaled;
            changed = true;
        }
    }
    return changed;
}

bool controller_output_policy_replace_host_lightbar_color(
    uint8_t *payload,
    uint16_t len,
    uint8_t red,
    uint8_t green,
    uint8_t blue
) {
    if (!host_output_writes_lightbar_color(payload, len)) {
        return false;
    }

    payload[kLightbarRedOffset] = red;
    payload[kLightbarGreenOffset] = green;
    payload[kLightbarBlueOffset] = blue;
    return true;
}
