//
// Created by awalol on 2026/3/4.
// Modified for DS5 Bridge companion firmware and app integration.
//

#ifndef DS5_BRIDGE_BT_H
#define DS5_BRIDGE_BT_H

#include <cstdint>

enum CHANNEL_TYPE {
    INTERRUPT,
    CONTROL
};

enum ControllerType : uint8_t {
    ControllerTypeUnknown = 0,
    ControllerTypeDualSense = 1,
    ControllerTypeDualSenseEdge = 2,
};

enum BtControllerDisconnectIntent : uint8_t {
    BtControllerDisconnectIntentNone = 0,
    BtControllerDisconnectIntentSleep = 1,
    BtControllerDisconnectIntentIdleTimeout = 2,
};

struct BtDeviceIdentitySnapshot {
    bool address_known;
    bool controller_connected;
    bool link_key_known;
    bool pairing_active;
    uint8_t link_key_type;
    char address[18];
    char name[32];
    uint16_t vendor_id;
    uint16_t product_id;
};

typedef void (*bt_data_callback_t)(CHANNEL_TYPE channel, uint8_t *data, uint16_t len);

int bt_init();
void bt_register_data_callback(bt_data_callback_t callback);
bool bt_is_controller_connected();
uint8_t bt_controller_type();
int8_t bt_get_signal_strength();
bool bt_has_signal_strength();
bool bt_disconnect();
bool bt_disconnect_with_intent(BtControllerDisconnectIntent intent);
bool bt_expected_disconnect_pending();
bool bt_power_off_controller();
// Powers the controller off after it rests on a charging dock; on by default.
void bt_set_dock_power_off_enabled(bool enabled);
// Takes each normalized input report. Call from the main loop, not a BTstack
// callback: it may send the power-off request.
void bt_note_dock_input_report(uint8_t const *report, uint16_t len);
bool bt_request_scan();
// Wake-on-LAN: no controller link, pairing or recent incoming page.
bool bt_wake_controllers_quiet();
// Suspends (or restores) page and inquiry scans while Wi-Fi owns the radio.
void bt_set_wake_radio_quiet(bool quiet);
// The controller has confirmed scans are off; Wi-Fi may start.
bool bt_wake_radio_ready();
void bt_quiesce_gameplay_output();
bool bt_forget_pairings();
bool bt_forget_pairing(uint8_t address[6]);
bool bt_get_device_identity(BtDeviceIdentitySnapshot *snapshot);
bool bt_pairing_active();
bool bt_set_idle_disconnect_timeout_minutes(uint16_t minutes);
uint16_t bt_idle_disconnect_timeout_minutes();
void bt_write(uint8_t* data,uint16_t len);
bool bt_write_classified_output(uint8_t* data,uint16_t len);
bool bt_sanitize_host_speaker_amp_ownership(uint8_t* data,uint16_t len);
bool bt_sanitize_host_speaker_amp_ownership_payload(uint8_t* payload,uint16_t len);
bool bt_sanitize_host_mic_ownership(uint8_t* data,uint16_t len);
bool bt_sanitize_host_mic_ownership_payload(uint8_t* payload,uint16_t len);
bool bt_apply_classic_rumble_gain_payload(uint8_t* payload,uint16_t len);
bool bt_write_audio_stream(uint8_t* data,uint16_t len);
void bt_drain_audio_stream();
void bt_reset_output_debug_stats();
struct bt_output_debug_stats {
    uint32_t audio_0x36_enqueue_to_send_max_us;
    uint32_t audio_0x36_send_gap_max_us;
    uint32_t audio_0x36_late_count_over_12000_us;
    uint32_t audio_0x36_drop_oldest_count;
    uint32_t non_audio_reports_between_audio_max;
    uint32_t bt_audio_queue_depth_max;
    uint32_t audio_0x36_enqueued_count;
    uint32_t audio_0x36_sent_count;
    uint32_t audio_l2cap_send_fail_count;
    uint32_t normal_0x31_rx_count;
    uint32_t normal_0x31_sent_count;
};
void bt_get_output_debug_stats(bt_output_debug_stats *stats);
void bt_set_lightbar_color(uint8_t red, uint8_t green, uint8_t blue, uint8_t brightness_percent);
void bt_set_player_led_enabled(bool enabled);
void bt_set_edge_profile_switching_blocked(bool blocked);
void bt_set_mute_led(bool enabled);
void bt_set_microphone_state(uint8_t volume_percent, bool muted, bool control_mute_led, bool mute_led);
void bt_set_speaker_output_gain(uint8_t gain);
uint8_t bt_speaker_output_gain();
void bt_set_speaker_gain_auto(bool enabled);
void bt_set_speaker_headphones_only(bool enabled);
void bt_set_speaker_output_enabled(bool enabled, bool headset_plugged = false, bool force = false);
void bt_rearm_speaker_output_route(bool headset_plugged);
void bt_refresh_speaker_output();
void bt_set_classic_rumble_gain(uint16_t gain_percent);
uint16_t bt_classic_rumble_gain();
void bt_set_classic_rumble_v1_enabled(bool enabled);
bool bt_classic_rumble_v1_enabled();
void bt_set_classic_rumble_output(uint8_t right, uint8_t left);
void bt_set_adaptive_trigger_effect(uint8_t mode, uint8_t intensity_percent, uint8_t target = 0);
void bt_set_custom_adaptive_trigger_effect(
    uint8_t mode,
    uint8_t start_percent,
    uint8_t wall_percent,
    uint8_t force_percent,
    uint8_t target = 0
);
void bt_set_custom_adaptive_trigger_effects(
    uint8_t right_mode,
    uint8_t right_start_percent,
    uint8_t right_wall_percent,
    uint8_t right_force_percent,
    bool right_active,
    uint8_t left_mode,
    uint8_t left_start_percent,
    uint8_t left_wall_percent,
    uint8_t left_force_percent,
    bool left_active,
    // DualSense motor power byte sent with the effects; pass the game's
    // body-rumble nibble so a persistent effect does not reset it.
    uint8_t motor_power
);
void bt_replay_adaptive_trigger_effect(
    uint8_t const *right_trigger,
    bool right_valid,
    uint8_t const *left_trigger,
    bool left_valid,
    uint8_t motor_power,
    bool motor_power_valid
);
void bt_reset_adaptive_triggers();
void bt_set_lightbar_restore_enabled(bool enabled);
void bt_schedule_lightbar_restore(uint32_t delay_ms);
// Host output ownership of the lightbar, reset with each controller session.
void bt_note_host_lightbar_set();
void bt_note_host_lightbar_released();
bool bt_host_lightbar_owned();
// Updates the color a restore applies without showing it now.
void bt_save_lightbar_color(uint8_t red, uint8_t green, uint8_t blue, uint8_t brightness_percent);
// The brightness the bridge's own color uses; game colors are scaled by it too.
uint8_t bt_lightbar_brightness_percent();
// Battery level on the lightbar: a ds5::lightbar_battery::Mode value.
void bt_set_lightbar_battery_mode(uint8_t mode);
// The controller's latest decoded battery reading, from each input report.
void bt_note_controller_battery(uint8_t percent, uint8_t raw_power_state);
void bt_lightbar_loop();
void bt_signal_strength_loop();
void bt_inquiry_loop();
void bt_connection_recovery_loop();
void bt_feature_prefetch_loop();
void bt_output_retry_loop();
// Call after each top-level tud_task(): refills the bounded Bluetooth send
// allowance and issues send requests deferred by nested BTstack callbacks.
void bt_output_service_after_usb();
// Copies the cached feature report payload (without its report ID byte) into
// buffer and requests a fresh copy when needed. Returns whether a cached report
// existed; *copied receives the payload bytes written.
bool bt_copy_feature_data(uint8_t report_id, uint8_t *buffer, uint16_t capacity, uint16_t *copied);
void init_feature();
void set_feature_data(uint8_t reportId, uint8_t const* data,uint16_t len);

#endif //DS5_BRIDGE_BT_H
