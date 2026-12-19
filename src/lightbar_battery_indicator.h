#ifndef DS5_BRIDGE_LIGHTBAR_BATTERY_INDICATOR_H
#define DS5_BRIDGE_LIGHTBAR_BATTERY_INDICATOR_H

#include <cstdint>

#include "dualsense_battery_status.h"
#include "dualsense_output.h"

// Battery level on the lightbar (GitHub #167). The decisions live here so the
// thresholds, colors and pulse cadence are host tested; bt.cpp only keeps time
// and queues the reports.
namespace ds5::lightbar_battery {

enum class Mode : uint8_t {
    Off = 0,
    // Pulse red while discharging at a low charge, over any color.
    LowBatteryWarning = 1,
    // Green to red by charge in place of the user's color, plus the warning.
    BatteryColor = 2,
};
constexpr uint8_t kModeMax = static_cast<uint8_t>(Mode::BatteryColor);

struct Color {
    uint8_t red = 0;
    uint8_t green = 0;
    uint8_t blue = 0;
};

constexpr bool operator==(Color left, Color right) {
    return left.red == right.red && left.green == right.green && left.blue == right.blue;
}

constexpr bool operator!=(Color left, Color right) {
    return !(left == right);
}

// Readings arrive in 10% buckets (5, 15, 25 ...). The warning starts at the 15%
// bucket and clears only above the 25% bucket, so a reading that wobbles
// between two buckets under rumble load cannot flicker the pulse on and off.
constexpr uint8_t kLowBatteryWarnPercent = 15;
constexpr uint8_t kLowBatteryClearPercent = 25;

// One lightbar step per 62.5 ms, 16 a second at most: smooth enough to read as
// a breath, and each step is one coalesced state report, never a queue.
constexpr uint32_t kPulseStepUs = 62'500;
// 32 steps make a 2 s bright-dim-bright cycle.
constexpr uint32_t kPulseStepsPerCycle = 32;
// The dim end stays lit so the warning never looks like the light went out.
constexpr uint8_t kPulseFloorPercent = 10;
constexpr uint8_t kPulseRed = 0xff;

// A noisy reading may hop between neighbouring buckets; the battery color
// follows it at most this often once a color is showing.
constexpr uint32_t kBatteryColorRefreshUs = 10'000'000;

// The charge colors meet at these buckets: red at or below 15%, yellow at 55%,
// green at 95% and above.
constexpr uint8_t kBatteryColorRedPercent = 15;
constexpr uint8_t kBatteryColorYellowPercent = 55;
constexpr uint8_t kBatteryColorGreenPercent = 95;

constexpr bool mode_valid(uint16_t value) {
    return value <= kModeMax;
}

constexpr bool battery_known(uint8_t percent) {
    return percent <= 100;
}

// Charging or on external power never warns; neither does an unknown reading.
constexpr bool next_low_battery_warning(
    Mode mode,
    bool active,
    uint8_t percent,
    uint8_t raw_power_state
) {
    if (
        mode == Mode::Off
        || raw_power_state != dualsense_battery::kPowerDischarging
        || !battery_known(percent)
    ) {
        return false;
    }
    if (percent <= kLowBatteryWarnPercent) {
        return true;
    }
    return active && percent <= kLowBatteryClearPercent;
}

constexpr uint8_t ramp_channel(uint8_t numerator, uint8_t span) {
    return static_cast<uint8_t>((static_cast<uint16_t>(0xff) * numerator + span / 2) / span);
}

constexpr Color battery_color(uint8_t percent) {
    constexpr uint8_t lower_span = kBatteryColorYellowPercent - kBatteryColorRedPercent;
    constexpr uint8_t upper_span = kBatteryColorGreenPercent - kBatteryColorYellowPercent;
    if (percent <= kBatteryColorRedPercent) {
        return Color{0xff, 0x00, 0x00};
    }
    if (percent < kBatteryColorYellowPercent) {
        return Color{
            0xff,
            ramp_channel(static_cast<uint8_t>(percent - kBatteryColorRedPercent), lower_span),
            0x00
        };
    }
    if (percent < kBatteryColorGreenPercent) {
        return Color{
            ramp_channel(static_cast<uint8_t>(kBatteryColorGreenPercent - percent), upper_span),
            0xff,
            0x00
        };
    }
    return Color{0x00, 0xff, 0x00};
}

// The bridge's own color: the charge color stands in for the user's in Battery
// color mode once the controller has reported a charge.
constexpr Color own_color(Mode mode, uint8_t percent, Color user_color) {
    return mode == Mode::BatteryColor && battery_known(percent)
        ? battery_color(percent)
        : user_color;
}

constexpr bool battery_color_refresh_due(
    uint8_t shown_percent,
    uint8_t percent,
    uint32_t since_shown_us
) {
    if (!battery_known(percent) || percent == shown_percent) {
        return false;
    }
    return !battery_known(shown_percent) || since_shown_us >= kBatteryColorRefreshUs;
}

constexpr uint32_t pulse_step(uint32_t elapsed_us) {
    return elapsed_us / kPulseStepUs;
}

// A triangle wave that starts bright, so the warning is noticed at once.
constexpr uint8_t pulse_level_percent(uint32_t step) {
    constexpr uint32_t half_cycle = kPulseStepsPerCycle / 2;
    const uint32_t phase = step % kPulseStepsPerCycle;
    const uint32_t dimming = phase <= half_cycle ? phase : kPulseStepsPerCycle - phase;
    return static_cast<uint8_t>(
        100 - ((100u - kPulseFloorPercent) * dimming + half_cycle / 2) / half_cycle
    );
}

// The brightness setting scales the pulse like every other lightbar color.
constexpr Color pulse_color(uint32_t step, uint8_t brightness_percent) {
    const uint32_t brightness = brightness_percent > 100 ? 100 : brightness_percent;
    const uint32_t level = pulse_level_percent(step);
    return Color{
        static_cast<uint8_t>((static_cast<uint32_t>(kPulseRed) * level * brightness + 5'000) / 10'000),
        0x00,
        0x00
    };
}

// A lightbar-only state payload: the lightbar valid bit and its color, nothing
// else. It cannot change rumble, haptics, triggers, audio routing or the player
// LEDs, and it merges into the coalesced state slot without disturbing them.
inline bool render_lightbar_payload(uint8_t *payload, uint16_t len, Color color) {
    if (payload == nullptr || len <= output::kLightbarBlueOffset) {
        return false;
    }
    payload[output::kValidFlag1Offset] |= output::kFlag1LightbarControlEnable;
    payload[output::kLightbarRedOffset] = color.red;
    payload[output::kLightbarGreenOffset] = color.green;
    payload[output::kLightbarBlueOffset] = color.blue;
    return true;
}

} // namespace ds5::lightbar_battery

#endif // DS5_BRIDGE_LIGHTBAR_BATTERY_INDICATOR_H
