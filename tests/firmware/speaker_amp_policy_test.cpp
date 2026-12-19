// Auto speaker gain hands the game the controller's speaker amp, as over USB
// (GitHub #136); Headphones Only keeps the controller's speaker silent at all
// times, so audio plays only through headphones plugged into it (GitHub #162).

#include <array>
#include <cstdint>
#include <cstdio>
#include <cstdlib>

#include "controller_output_policy.h"
#include "dualsense_output.h"
#include "speaker_amp_policy.h"

#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            std::fprintf(stderr, "speaker amp policy check failed at %d: %s\n", __LINE__, #condition); \
            std::exit(1); \
        } \
    } while (0)

using namespace ds5::output;
using ds5::speaker_amp::HostSpeakerAmp;
using ds5::speaker_amp::SpeakerAmpConfig;
using ds5::speaker_amp::SpeakerRoute;

namespace {

using Payload = std::array<uint8_t, kBtOutputReportSize - 3>;

// A game report that sets every audio amp field, as libScePad does over USB.
Payload game_amp_report() {
    Payload payload{};
    payload[kValidFlag0Offset] = kFlag0HeadphoneVolumeEnable
        | kFlag0SpeakerVolumeEnable
        | kFlag0AudioControlEnable
        | kFlag0CompatibleVibration;
    payload[kValidFlag1Offset] = kFlag1AudioControl2Enable | kFlag1LightbarControlEnable;
    payload[kHeadphoneVolumeOffset] = 0x50;
    payload[kSpeakerVolumeOffset] = 0x5a;
    payload[kAudioControlOffset] = kAudioFlagsOutputPathHeadphones;
    payload[kAudioControl2Offset] = 0x06;
    payload[kLightbarRedOffset] = 0x88;
    return payload;
}

Payload route(SpeakerRoute speaker_route, SpeakerAmpConfig const &config, HostSpeakerAmp const &host = {}) {
    Payload payload{};
    ds5::speaker_amp::render_speaker_route(payload.data(), payload.size(), speaker_route, config, host);
    return payload;
}

void manual_gain_keeps_the_bridge_owning_the_speaker_amp() {
    controller_output_policy_set_speaker_gain_auto(false);
    auto payload = game_amp_report();
    CHECK(controller_output_policy_sanitize_host_speaker_amp_payload(payload.data(), payload.size()));
    CHECK(payload[kValidFlag0Offset] == kFlag0CompatibleVibration);
    CHECK(payload[kValidFlag1Offset] == kFlag1LightbarControlEnable);
    CHECK(payload[kHeadphoneVolumeOffset] == 0);
    CHECK(payload[kSpeakerVolumeOffset] == 0);
    CHECK(payload[kAudioControlOffset] == 0);
    CHECK(payload[kAudioControl2Offset] == 0);
    CHECK(payload[kLightbarRedOffset] == 0x88);
}

void auto_gain_passes_the_game_speaker_volume_and_preamp_gain() {
    controller_output_policy_set_speaker_gain_auto(true);
    auto payload = game_amp_report();
    payload[kAudioControlOffset] = 0x39;
    CHECK(controller_output_policy_sanitize_host_speaker_amp_payload(payload.data(), payload.size()));
    // Speaker volume and preamp gain, with their flags, reach the controller.
    CHECK(payload[kValidFlag0Offset] == (kFlag0SpeakerVolumeEnable | kFlag0CompatibleVibration));
    CHECK(payload[kValidFlag1Offset] == (kFlag1AudioControl2Enable | kFlag1LightbarControlEnable));
    CHECK(payload[kSpeakerVolumeOffset] == 0x5a);
    CHECK(payload[kAudioControl2Offset] == 0x06);
    // The headphone volume and output path stay the bridge's.
    CHECK(payload[kHeadphoneVolumeOffset] == 0);
    CHECK(payload[kAudioControlOffset] == 0);

    // A report that touches neither amp field is left alone.
    Payload untouched{};
    untouched[kValidFlag0Offset] = kFlag0CompatibleVibration;
    untouched[kMotorRightOffset] = 0x40;
    CHECK(!controller_output_policy_sanitize_host_speaker_amp_payload(untouched.data(), untouched.size()));

    // An unflagged speaker volume byte is not the game's and is still cleared.
    Payload unflagged{};
    unflagged[kValidFlag0Offset] = kFlag0HeadphoneVolumeEnable;
    unflagged[kSpeakerVolumeOffset] = 0x33;
    CHECK(controller_output_policy_sanitize_host_speaker_amp_payload(unflagged.data(), unflagged.size()));
    CHECK(unflagged[kSpeakerVolumeOffset] == 0);
    controller_output_policy_set_speaker_gain_auto(false);
}

void headphones_only_keeps_the_speaker_amp_from_the_game() {
    // Auto speaker gain would hand the game the amp; Headphones Only holds it
    // at zero instead, so the game's volume and preamp gain are stripped.
    controller_output_policy_set_speaker_gain_auto(true);
    controller_output_policy_set_headphones_only(true);
    auto payload = game_amp_report();
    CHECK(controller_output_policy_sanitize_host_speaker_amp_payload(payload.data(), payload.size()));
    CHECK(payload[kValidFlag0Offset] == kFlag0CompatibleVibration);
    CHECK(payload[kValidFlag1Offset] == kFlag1LightbarControlEnable);
    CHECK(payload[kSpeakerVolumeOffset] == 0);
    CHECK(payload[kAudioControl2Offset] == 0);
    CHECK(payload[kLightbarRedOffset] == 0x88);

    // Turning Headphones Only off gives the amp back to the game.
    controller_output_policy_set_headphones_only(false);
    auto returned = game_amp_report();
    CHECK(controller_output_policy_sanitize_host_speaker_amp_payload(returned.data(), returned.size()));
    CHECK(returned[kValidFlag0Offset] == (kFlag0SpeakerVolumeEnable | kFlag0CompatibleVibration));
    CHECK(returned[kSpeakerVolumeOffset] == 0x5a);
    CHECK(returned[kAudioControl2Offset] == 0x06);
    controller_output_policy_set_speaker_gain_auto(false);
}

// Speaker audio is sent in every case but one: Headphones Only with nothing
// plugged into the controller.
static_assert(ds5::speaker_amp::speaker_audio_allowed(false, false));
static_assert(ds5::speaker_amp::speaker_audio_allowed(false, true));
static_assert(ds5::speaker_amp::speaker_audio_allowed(true, true));
static_assert(!ds5::speaker_amp::speaker_audio_allowed(true, false));

void host_speaker_amp_remembers_only_fields_the_game_flagged() {
    controller_output_policy_reset_host_speaker_amp();
    HostSpeakerAmp host = controller_output_policy_host_speaker_amp();
    CHECK(!host.volume_valid);
    CHECK(!host.control2_valid);

    Payload volume_only{};
    volume_only[kValidFlag0Offset] = kFlag0SpeakerVolumeEnable;
    volume_only[kSpeakerVolumeOffset] = 0x48;
    volume_only[kAudioControl2Offset] = 0x07;
    controller_output_policy_note_host_speaker_amp(volume_only.data(), volume_only.size());
    host = controller_output_policy_host_speaker_amp();
    CHECK(host.volume_valid && host.volume == 0x48);
    CHECK(!host.control2_valid);

    // A later report without the flags keeps what the game set before.
    Payload unrelated{};
    unrelated[kValidFlag1Offset] = kFlag1LightbarControlEnable;
    controller_output_policy_note_host_speaker_amp(unrelated.data(), unrelated.size());
    host = controller_output_policy_host_speaker_amp();
    CHECK(host.volume_valid && host.volume == 0x48);

    Payload gain{};
    gain[kValidFlag1Offset] = kFlag1AudioControl2Enable;
    gain[kAudioControl2Offset] = 0x05;
    controller_output_policy_note_host_speaker_amp(gain.data(), gain.size());
    host = controller_output_policy_host_speaker_amp();
    CHECK(host.control2_valid && host.control2 == 0x05);

    // A short report that ends before a flagged byte records nothing for it.
    HostSpeakerAmp short_host{};
    CHECK(!ds5::speaker_amp::note_host_speaker_amp(short_host, gain.data(), kAudioControl2Offset));
    CHECK(!short_host.control2_valid);

    controller_output_policy_reset_host_speaker_amp();
    host = controller_output_policy_host_speaker_amp();
    CHECK(!host.volume_valid && !host.control2_valid);
}

void manual_speaker_route_sets_full_volume_and_the_app_gain() {
    const Payload payload = route(SpeakerRoute::Speaker, {.gain_auto = false, .manual_gain = 4});
    CHECK(payload[kValidFlag0Offset] == (kFlag0AudioControlEnable | kFlag0SpeakerVolumeEnable));
    CHECK(payload[kValidFlag1Offset] == kFlag1AudioControl2Enable);
    CHECK(payload[kSpeakerVolumeOffset] == kSpeakerVolumeMax);
    CHECK(payload[kAudioControlOffset] == kAudioFlagsOutputPathSpeaker);
    CHECK(payload[kAudioControl2Offset] == 4);

    // A game's values never replace the app's level outside Auto.
    const HostSpeakerAmp host{.volume_valid = true, .volume = 0x40, .control2_valid = true, .control2 = 0x07};
    const Payload with_host = route(SpeakerRoute::Speaker, {.gain_auto = false, .manual_gain = 9}, host);
    CHECK(with_host[kSpeakerVolumeOffset] == kSpeakerVolumeMax);
    CHECK(with_host[kAudioControl2Offset] == 7);
}

void auto_speaker_route_replays_the_game_amp_or_leaves_the_controller_gain() {
    // Nothing from the game yet: full volume, and no preamp gain at all so
    // the controller keeps its own, as a wired controller does.
    const Payload fresh = route(SpeakerRoute::Speaker, {.gain_auto = true, .manual_gain = 4});
    CHECK(fresh[kValidFlag0Offset] == (kFlag0AudioControlEnable | kFlag0SpeakerVolumeEnable));
    CHECK(fresh[kValidFlag1Offset] == 0);
    CHECK(fresh[kSpeakerVolumeOffset] == kSpeakerVolumeMax);
    CHECK(fresh[kAudioControlOffset] == kAudioFlagsOutputPathSpeaker);
    CHECK(fresh[kAudioControl2Offset] == 0);

    const HostSpeakerAmp host{.volume_valid = true, .volume = 0x4c, .control2_valid = true, .control2 = 0x06};
    const Payload game = route(SpeakerRoute::Speaker, {.gain_auto = true, .manual_gain = 2}, host);
    CHECK(game[kValidFlag1Offset] == kFlag1AudioControl2Enable);
    CHECK(game[kSpeakerVolumeOffset] == 0x4c);
    CHECK(game[kAudioControl2Offset] == 0x06);

    const HostSpeakerAmp gain_only{.volume_valid = false, .volume = 0, .control2_valid = true, .control2 = 0x03};
    const Payload partial = route(SpeakerRoute::Speaker, {.gain_auto = true}, gain_only);
    CHECK(partial[kSpeakerVolumeOffset] == kSpeakerVolumeMax);
    CHECK(partial[kAudioControl2Offset] == 0x03);
}

void headphone_route_mutes_the_speaker_amp_only_for_headphones_only() {
    const Payload plain = route(SpeakerRoute::Headphones, {.headphones_only = false});
    CHECK(plain[kValidFlag0Offset] == (kFlag0AudioControlEnable | kFlag0HeadphoneVolumeEnable));
    CHECK(plain[kValidFlag1Offset] == 0);
    CHECK(plain[kHeadphoneVolumeOffset] == kHeadphoneVolumeMax);
    CHECK(plain[kAudioControlOffset] == kAudioFlagsOutputPathHeadphones);

    const Payload only = route(SpeakerRoute::Headphones, {.gain_auto = true, .headphones_only = true});
    CHECK(only[kValidFlag0Offset] == (
        kFlag0AudioControlEnable | kFlag0HeadphoneVolumeEnable | kFlag0SpeakerVolumeEnable
    ));
    CHECK(only[kSpeakerVolumeOffset] == 0);
    CHECK(only[kHeadphoneVolumeOffset] == kHeadphoneVolumeMax);
    CHECK(only[kAudioControlOffset] == kAudioFlagsOutputPathHeadphones);
    CHECK(only[kValidFlag1Offset] == 0);
}

void headphones_only_silences_the_primer_and_the_speaker_route() {
    // Without Headphones Only the primer is the ordinary speaker route.
    const SpeakerAmpConfig manual{.gain_auto = false, .manual_gain = 5};
    CHECK(route(SpeakerRoute::HeadphonesPrimer, manual) == route(SpeakerRoute::Speaker, manual));

    const Payload silent = route(SpeakerRoute::HeadphonesPrimer, {.manual_gain = 5, .headphones_only = true});
    CHECK(silent[kValidFlag0Offset] == (kFlag0AudioControlEnable | kFlag0SpeakerVolumeEnable));
    CHECK(silent[kAudioControlOffset] == kAudioFlagsOutputPathSpeaker);
    CHECK(silent[kSpeakerVolumeOffset] == 0);
    CHECK(silent[kValidFlag1Offset] == 0);

    // The speaker route itself is silent too, whatever the app's gain, Auto
    // speaker gain or the game asked for. It carries no preamp gain.
    CHECK(route(SpeakerRoute::Speaker, {.manual_gain = 5, .headphones_only = true}) == silent);
    const HostSpeakerAmp host{.volume_valid = true, .volume = 0x5a, .control2_valid = true, .control2 = 0x06};
    CHECK(route(SpeakerRoute::Speaker, {.gain_auto = true, .headphones_only = true}, host) == silent);
}

void closed_route_selects_the_headphone_path_and_nothing_else() {
    const Payload closed = route(SpeakerRoute::Closed, {.gain_auto = true, .headphones_only = true});
    CHECK(closed[kValidFlag0Offset] == kFlag0AudioControlEnable);
    CHECK(closed[kValidFlag1Offset] == 0);
    CHECK(closed[kAudioControlOffset] == kAudioFlagsOutputPathHeadphones);
    CHECK(closed[kSpeakerVolumeOffset] == 0);
}

} // namespace

int main() {
    manual_gain_keeps_the_bridge_owning_the_speaker_amp();
    auto_gain_passes_the_game_speaker_volume_and_preamp_gain();
    headphones_only_keeps_the_speaker_amp_from_the_game();
    host_speaker_amp_remembers_only_fields_the_game_flagged();
    manual_speaker_route_sets_full_volume_and_the_app_gain();
    auto_speaker_route_replays_the_game_amp_or_leaves_the_controller_gain();
    headphone_route_mutes_the_speaker_amp_only_for_headphones_only();
    headphones_only_silences_the_primer_and_the_speaker_route();
    closed_route_selects_the_headphone_path_and_nothing_else();
    std::printf("Speaker amp policy checks passed\n");
    return 0;
}
