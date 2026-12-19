// The lightbar brightness setting dims game colors too (GitHub #178), and the
// battery level can show on the lightbar (GitHub #167) without adding traffic
// that could hold up the audio and haptics streams.

#include <array>
#include <cstdint>
#include <cstdio>
#include <cstdlib>

#include "controller_output_policy.h"
#include "dualsense_battery_status.h"
#include "dualsense_output.h"
#include "lightbar_battery_indicator.h"
#include "output_scheduler.h"

#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            std::fprintf(stderr, "lightbar battery check failed at %d: %s\n", __LINE__, #condition); \
            std::exit(1); \
        } \
    } while (0)

using namespace ds5::output;
namespace lightbar = ds5::lightbar_battery;
using lightbar::Color;
using lightbar::Mode;
using ds5::dualsense_battery::kPowerCharging;
using ds5::dualsense_battery::kPowerDischarging;
using ds5::dualsense_battery::kPowerFull;
using ds5::dualsense_battery::kUnknownPercent;

namespace {

using Payload = std::array<uint8_t, kCommonPayloadSize>;

// Every persona that lets the host set the lightbar (DualSense, DualSense
// Edge, DS4) hands controller_output_submit_usb_payload this same DualSense
// payload shape: the DS4 persona maps its LED bytes onto it.
Payload host_lightbar_payload(uint8_t red, uint8_t green, uint8_t blue) {
    Payload payload{};
    payload[kValidFlag0Offset] = kFlag0HapticsSelect;
    payload[kValidFlag1Offset] = kFlag1LightbarControlEnable | kFlag1PlayerIndicatorControlEnable;
    payload[kMotorRightOffset] = 0x40;
    payload[kMotorLeftOffset] = 0x80;
    payload[kLedBrightnessOffset] = 0x01;
    payload[kPlayerLedsOffset] = kPlayerLed1Instant;
    payload[kLightbarRedOffset] = red;
    payload[kLightbarGreenOffset] = green;
    payload[kLightbarBlueOffset] = blue;
    return payload;
}

void check_only_lightbar_bytes_differ(Payload const &before, Payload const &after) {
    for (std::size_t i = 0; i < before.size(); ++i) {
        if (i == kLightbarRedOffset || i == kLightbarGreenOffset || i == kLightbarBlueOffset) {
            continue;
        }
        CHECK(before[i] == after[i]);
    }
}

void game_colors_follow_the_brightness_setting() {
    // The Last of Us sets pink; at 30% it must reach the controller dimmed.
    const Payload pink = host_lightbar_payload(0xff, 0x40, 0x80);
    Payload payload = pink;
    CHECK(controller_output_policy_host_output_sets_lightbar(payload.data(), payload.size()));
    CHECK(controller_output_policy_scale_host_lightbar_payload(payload.data(), payload.size(), 30));
    CHECK(payload[kLightbarRedOffset] == 77);
    CHECK(payload[kLightbarGreenOffset] == 19);
    CHECK(payload[kLightbarBlueOffset] == 38);
    // Rumble, player LEDs and every flag pass through untouched.
    check_only_lightbar_bytes_differ(pink, payload);

    // Scaling is the same rounding the bridge uses for its own color, applied
    // once to the game's bytes; the app's color never takes this path.
    for (unsigned brightness = 0; brightness <= 100; brightness += 10) {
        Payload scaled = pink;
        controller_output_policy_scale_host_lightbar_payload(
            scaled.data(),
            scaled.size(),
            static_cast<uint8_t>(brightness)
        );
        CHECK(scaled[kLightbarRedOffset] == scaled_percent(0xff, static_cast<uint8_t>(brightness)));
        CHECK(scaled[kLightbarGreenOffset] == scaled_percent(0x40, static_cast<uint8_t>(brightness)));
        CHECK(scaled[kLightbarBlueOffset] == scaled_percent(0x80, static_cast<uint8_t>(brightness)));
    }

    // Full brightness leaves the game's report byte for byte.
    payload = pink;
    CHECK(!controller_output_policy_scale_host_lightbar_payload(payload.data(), payload.size(), 100));
    CHECK(payload == pink);

    // At 0% the color goes dark, but ownership was decided on the game's own
    // color first, so a dimmed game color never triggers a restore.
    payload = pink;
    const bool sets = controller_output_policy_host_output_sets_lightbar(payload.data(), payload.size());
    const bool clears = controller_output_policy_host_output_clears_lightbar(payload.data(), payload.size());
    CHECK(controller_output_policy_scale_host_lightbar_payload(payload.data(), payload.size(), 0));
    CHECK(sets && !clears);
    CHECK((payload[kLightbarRedOffset] | payload[kLightbarGreenOffset] | payload[kLightbarBlueOffset]) == 0);
}

void reports_without_a_lightbar_color_are_left_alone() {
    // Lightbar bytes without the valid bit are ignored by the controller and
    // must not be rewritten (that could look like a new color to a later check).
    Payload payload = host_lightbar_payload(0x10, 0x20, 0x30);
    payload[kValidFlag1Offset] = kFlag1PlayerIndicatorControlEnable;
    const Payload original = payload;
    CHECK(!controller_output_policy_scale_host_lightbar_payload(payload.data(), payload.size(), 50));
    CHECK(!controller_output_policy_replace_host_lightbar_color(payload.data(), payload.size(), 1, 2, 3));
    CHECK(payload == original);

    // Short reports (hidapi on Linux and macOS) that end before the color.
    payload = host_lightbar_payload(0x10, 0x20, 0x30);
    CHECK(!controller_output_policy_scale_host_lightbar_payload(payload.data(), kLightbarBlueOffset, 50));
    CHECK(!controller_output_policy_scale_host_lightbar_payload(nullptr, kCommonPayloadSize, 50));
    CHECK(payload[kLightbarBlueOffset] == 0x30);

    // A lightbar override strips the game's claim first, so nothing is scaled.
    payload = host_lightbar_payload(0x10, 0x20, 0x30);
    controller_output_policy_sanitize_host_lightbar_payload(payload.data(), payload.size(), true);
    CHECK(!controller_output_policy_scale_host_lightbar_payload(payload.data(), payload.size(), 50));
}

void pulse_replaces_only_the_game_color() {
    const Payload pink = host_lightbar_payload(0xff, 0x40, 0x80);
    Payload payload = pink;
    CHECK(controller_output_policy_replace_host_lightbar_color(payload.data(), payload.size(), 0x99, 0, 0));
    CHECK(payload[kLightbarRedOffset] == 0x99);
    CHECK(payload[kLightbarGreenOffset] == 0);
    CHECK(payload[kLightbarBlueOffset] == 0);
    check_only_lightbar_bytes_differ(pink, payload);
}

void low_battery_warning_thresholds_and_hysteresis() {
    // Off never warns.
    CHECK(!lightbar::next_low_battery_warning(Mode::Off, false, 5, kPowerDischarging));
    CHECK(!lightbar::next_low_battery_warning(Mode::Off, true, 5, kPowerDischarging));

    for (Mode mode : {Mode::LowBatteryWarning, Mode::BatteryColor}) {
        // At or below 15% while discharging.
        CHECK(lightbar::next_low_battery_warning(mode, false, 5, kPowerDischarging));
        CHECK(lightbar::next_low_battery_warning(mode, false, 15, kPowerDischarging));
        CHECK(!lightbar::next_low_battery_warning(mode, false, 25, kPowerDischarging));
        // A wobble back to the 25% bucket keeps the pulse; 35% clears it.
        CHECK(lightbar::next_low_battery_warning(mode, true, 25, kPowerDischarging));
        CHECK(!lightbar::next_low_battery_warning(mode, true, 35, kPowerDischarging));
        // Charging or on external power never warns, even at 5%.
        CHECK(!lightbar::next_low_battery_warning(mode, false, 5, kPowerCharging));
        CHECK(!lightbar::next_low_battery_warning(mode, true, 5, kPowerCharging));
        CHECK(!lightbar::next_low_battery_warning(mode, true, 5, kPowerFull));
        // No reading yet, or a fault state, never warns.
        CHECK(!lightbar::next_low_battery_warning(mode, false, kUnknownPercent, kPowerDischarging));
        CHECK(!lightbar::next_low_battery_warning(mode, true, kUnknownPercent, kPowerDischarging));
        CHECK(!lightbar::next_low_battery_warning(mode, true, 5, 0x0f));
    }

    // Straight from the input report's status byte, as the decoder sees it.
    const auto low = ds5::dualsense_battery::decode_status(0x01);
    CHECK(lightbar::next_low_battery_warning(Mode::LowBatteryWarning, false, low.percent, low.raw_power_state));
    const auto low_charging = ds5::dualsense_battery::decode_status(0x11);
    CHECK(!lightbar::next_low_battery_warning(
        Mode::LowBatteryWarning, false, low_charging.percent, low_charging.raw_power_state));
    const auto fault = ds5::dualsense_battery::decode_status(0xa1);
    CHECK(!lightbar::next_low_battery_warning(Mode::LowBatteryWarning, false, fault.percent, fault.raw_power_state));
}

void battery_color_runs_green_to_yellow_to_red() {
    CHECK((lightbar::battery_color(100) == Color{0x00, 0xff, 0x00}));
    CHECK((lightbar::battery_color(95) == Color{0x00, 0xff, 0x00}));
    CHECK((lightbar::battery_color(75) == Color{0x80, 0xff, 0x00}));
    CHECK((lightbar::battery_color(55) == Color{0xff, 0xff, 0x00}));
    CHECK((lightbar::battery_color(25) == Color{0xff, 0x40, 0x00}));
    CHECK((lightbar::battery_color(15) == Color{0xff, 0x00, 0x00}));
    CHECK((lightbar::battery_color(5) == Color{0xff, 0x00, 0x00}));

    // Falling charge only ever moves toward red.
    Color previous = lightbar::battery_color(100);
    for (int percent = 100; percent >= 0; --percent) {
        const Color color = lightbar::battery_color(static_cast<uint8_t>(percent));
        CHECK(color.blue == 0);
        CHECK(color.red >= previous.red);
        CHECK(color.green <= previous.green);
        CHECK(color.red == 0xff || color.green == 0xff);
        previous = color;
    }
}

void battery_color_stands_in_for_the_user_color_only_when_known() {
    const Color user{0x12, 0x34, 0x56};
    CHECK(lightbar::own_color(Mode::Off, 5, user) == user);
    CHECK(lightbar::own_color(Mode::LowBatteryWarning, 5, user) == user);
    CHECK(lightbar::own_color(Mode::BatteryColor, kUnknownPercent, user) == user);
    CHECK(lightbar::own_color(Mode::BatteryColor, 55, user) == lightbar::battery_color(55));

    // The first reading shows at once; later changes at most every 10 s.
    CHECK(lightbar::battery_color_refresh_due(kUnknownPercent, 55, 0));
    CHECK(!lightbar::battery_color_refresh_due(55, 55, 60'000'000));
    CHECK(!lightbar::battery_color_refresh_due(55, 45, 9'999'999));
    CHECK(lightbar::battery_color_refresh_due(55, 45, 10'000'000));
    CHECK(!lightbar::battery_color_refresh_due(55, kUnknownPercent, 60'000'000));

    CHECK(lightbar::mode_valid(0));
    CHECK(lightbar::mode_valid(2));
    CHECK(!lightbar::mode_valid(3));
    CHECK(!lightbar::mode_valid(0x100));
}

void pulse_breathes_at_a_bounded_rate() {
    // 15-20 Hz or less: never more than 20 lightbar steps a second.
    CHECK(lightbar::kPulseStepUs >= 50'000);
    unsigned steps_in_one_second = 0;
    uint32_t last_step = 0xffffffffu;
    for (uint32_t t = 0; t < 1'000'000; t += 500) {
        const uint32_t step = lightbar::pulse_step(t);
        if (step != last_step) {
            ++steps_in_one_second;
            last_step = step;
        }
    }
    CHECK(steps_in_one_second == 16);

    // Starts bright, dims to the floor half a cycle later, and comes back.
    CHECK(lightbar::pulse_level_percent(0) == 100);
    CHECK(lightbar::pulse_level_percent(lightbar::kPulseStepsPerCycle / 2) == lightbar::kPulseFloorPercent);
    CHECK(lightbar::pulse_level_percent(lightbar::kPulseStepsPerCycle) == 100);
    int previous_level = lightbar::pulse_level_percent(0);
    for (uint32_t step = 1; step <= 3 * lightbar::kPulseStepsPerCycle; ++step) {
        const int level = lightbar::pulse_level_percent(step);
        CHECK(level >= lightbar::kPulseFloorPercent && level <= 100);
        // Smooth: no step jumps by more than a sixteenth of the range.
        CHECK(level - previous_level <= 6 && previous_level - level <= 6);
        previous_level = level;
    }

    // Red only, scaled by the brightness setting like every other color.
    for (uint32_t step = 0; step < lightbar::kPulseStepsPerCycle; ++step) {
        const Color full = lightbar::pulse_color(step, 100);
        const Color half = lightbar::pulse_color(step, 50);
        CHECK(full.green == 0 && full.blue == 0);
        CHECK(full.red >= 25);
        CHECK(half.red <= (full.red + 1) / 2 + 1);
        CHECK((lightbar::pulse_color(step, 0) == Color{}));
    }
    CHECK(lightbar::pulse_color(0, 100).red == 0xff);
    CHECK(lightbar::pulse_color(0, 50).red == 0x80);
}

void pulse_report_touches_only_the_lightbar() {
    // A fresh state report holds nothing but the lightbar: no rumble, haptics
    // selector, trigger, audio route, microphone or player LED claim.
    Payload payload{};
    CHECK(lightbar::render_lightbar_payload(payload.data(), payload.size(), Color{0x80, 0, 0}));
    CHECK(payload[kValidFlag0Offset] == 0);
    CHECK(payload[kValidFlag1Offset] == kFlag1LightbarControlEnable);
    CHECK(payload[kValidFlag2Offset] == 0);
    for (std::size_t i = 0; i < payload.size(); ++i) {
        if (i == kValidFlag1Offset || i == kLightbarRedOffset) {
            continue;
        }
        CHECK(payload[i] == 0);
    }
    CHECK(payload[kLightbarRedOffset] == 0x80);
    CHECK(!lightbar::render_lightbar_payload(payload.data(), kLightbarBlueOffset, Color{}));
}

void lightbar_state_never_takes_a_slot_audio_or_urgent_output_wants() {
    // Pulse steps only ever enter the coalesced state slot. Whatever else is
    // ready, an audio carrier or an urgent report always goes first.
    const OutputSchedulerConfig config{4, 3'000};
    for (int audio = 0; audio <= 1; ++audio) {
        for (int urgent = 0; urgent <= 1; ++urgent) {
            for (uint8_t consecutive_audio : {uint8_t{0}, uint8_t{4}, uint8_t{255}}) {
                for (uint32_t state_age : {0u, 3'000u, 1'000'000u}) {
                    const OutputSchedulerInputs inputs{
                        audio == 1,
                        urgent == 1,
                        true,
                        consecutive_audio,
                        state_age,
                    };
                    const OutputSchedulerChoice choice = output_scheduler_choose_interrupt_packet(inputs, config);
                    if (audio == 1) {
                        CHECK(choice == OutputSchedulerChoice::AudioStream);
                    } else if (urgent == 1) {
                        CHECK(choice == OutputSchedulerChoice::Urgent);
                    } else {
                        CHECK(choice == OutputSchedulerChoice::CoalescedState);
                    }
                }
            }
        }
    }
}

} // namespace

int main() {
    game_colors_follow_the_brightness_setting();
    reports_without_a_lightbar_color_are_left_alone();
    pulse_replaces_only_the_game_color();
    low_battery_warning_thresholds_and_hysteresis();
    battery_color_runs_green_to_yellow_to_red();
    battery_color_stands_in_for_the_user_color_only_when_known();
    pulse_breathes_at_a_bounded_rate();
    pulse_report_touches_only_the_lightbar();
    lightbar_state_never_takes_a_slot_audio_or_urgent_output_wants();
    std::printf("Lightbar battery checks passed\n");
    return 0;
}
