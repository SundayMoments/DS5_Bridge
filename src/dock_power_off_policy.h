#ifndef DS5_BRIDGE_DOCK_POWER_OFF_POLICY_H
#define DS5_BRIDGE_DOCK_POWER_OFF_POLICY_H

#include <cstdint>

// Powers a Bluetooth controller off once it rests on a contact charging dock,
// so it charges there instead of staying connected (GitHub #170).
//
// - The dock bit must hold for kDockedHoldUs, across reports no more than
//   kMaxReportGapUs apart. A longer gap says nothing about the dock in
//   between, so the wait starts again.
// - An undocked report, a disconnect or turning the setting off ends the
//   placement.
// - One request per placement. A controller that stays connected anyway is
//   not asked again until it leaves the dock; a gap alone does not end it.
namespace ds5::dock_power_off {

// Byte 53 of the normalized (USB-shaped, no report ID) input report holds the
// plug flags: bit 3 USB data, bit 4 USB power, bit 5 USB power while on
// Bluetooth, bit 6 the charging dock contacts. A USB-C cable sets only the
// lower bits, and the charging state in byte 52 cannot tell the two apart.
inline constexpr uint8_t kPlugStatusByte = 53;
inline constexpr uint8_t kDockDetectMask = 0x40;
inline constexpr uint32_t kDockedHoldUs = 2'000'000;
inline constexpr uint32_t kMaxReportGapUs = 750'000;

struct State {
    bool docked = false;
    bool requested = false;
    uint32_t docked_since_us = 0;
    uint32_t last_report_us = 0;
};

inline bool report_docked(uint8_t const *report, uint16_t len) {
    return report != nullptr
        && len > kPlugStatusByte
        && (report[kPlugStatusByte] & kDockDetectMask) != 0;
}

inline void reset(State &state) {
    state = {};
}

// Feeds one input report; now is the 32-bit microsecond clock. Returns true
// only for the report that should send the power-off request.
inline bool step(State &state, bool enabled, bool docked, uint32_t now) {
    if (!enabled || !docked) {
        reset(state);
        return false;
    }
    // Unsigned differences stay correct across the clock's wrap.
    if (!state.docked || now - state.last_report_us > kMaxReportGapUs) {
        state.docked = true;
        state.docked_since_us = now;
    }
    state.last_report_us = now;
    if (state.requested || now - state.docked_since_us < kDockedHoldUs) {
        return false;
    }
    state.requested = true;
    return true;
}

} // namespace ds5::dock_power_off

#endif // DS5_BRIDGE_DOCK_POWER_OFF_POLICY_H
