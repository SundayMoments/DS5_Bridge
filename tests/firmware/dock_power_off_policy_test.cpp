// Power off on a charging dock: the dock bit must hold for two seconds of
// fresh reports, and each placement asks at most once (GitHub #170).

#include <cstdint>
#include <cstdio>
#include <cstdlib>

#include "controller_state.h"
#include "dock_power_off_policy.h"

#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            std::fprintf(stderr, "dock power off check failed at %d: %s\n", __LINE__, #condition); \
            std::exit(1); \
        } \
    } while (0)

namespace dock = ds5::dock_power_off;

namespace {

constexpr uint32_t kReportUs = 4000;

struct Run {
    dock::State state{};
    uint32_t now = 0;
    unsigned requests = 0;

    explicit Run(uint32_t start_us = 0) : now(start_us) {}

    // Feeds reports for duration_us and returns how many asked to power off.
    unsigned feed(uint32_t duration_us, bool docked, bool enabled = true, uint32_t interval_us = kReportUs) {
        unsigned fired = 0;
        for (uint32_t t = 0; t < duration_us; t += interval_us) {
            if (dock::step(state, enabled, docked, now)) {
                ++fired;
            }
            now += interval_us;
        }
        requests += fired;
        return fired;
    }

    bool report(bool docked, bool enabled = true) {
        const bool fired = dock::step(state, enabled, docked, now);
        requests += fired ? 1u : 0u;
        return fired;
    }
};

} // namespace

int main() {
    // The dock flag is byte 53 bit 6 of the 63-byte normalized report. A
    // USB-C cable (data, power, or power while on Bluetooth) and the charging
    // state in byte 52 never read as docked.
    {
        uint8_t report[kDualSenseUsbInputReportSize]{};
        CHECK(!dock::report_docked(report, sizeof(report)));
        report[53] = 0x40;
        CHECK(dock::report_docked(report, sizeof(report)));
        report[53] = 0x08 | 0x10 | 0x20 | 0x01 | 0x02 | 0x04 | 0x80;
        report[52] = 0x15; // charging, 50%
        CHECK(!dock::report_docked(report, sizeof(report)));
        report[53] = 0x10 | 0x40;
        CHECK(dock::report_docked(report, sizeof(report)));
        CHECK(!dock::report_docked(report, 53));
        CHECK(!dock::report_docked(nullptr, sizeof(report)));
    }

    // Debounce: nothing before two seconds, then one request, never repeated
    // while the controller stays docked.
    {
        Run run;
        CHECK(run.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(run.now == dock::kDockedHoldUs);
        CHECK(run.report(true));
        run.now += kReportUs;
        CHECK(run.feed(30'000'000, true) == 0);
        CHECK(run.requests == 1);
    }

    // Plain USB-C charging never sets the dock bit, so it never asks.
    {
        Run run;
        CHECK(run.feed(60'000'000, false) == 0);
    }

    // Reports up to 750 ms apart keep the wait going.
    {
        Run run;
        CHECK(run.feed(dock::kDockedHoldUs, true, true, dock::kMaxReportGapUs) == 0);
        CHECK(run.report(true));
        CHECK(run.now == 3 * dock::kMaxReportGapUs);
    }

    // A longer gap restarts the wait at the next report.
    {
        Run run;
        run.feed(1'500'000, true);
        run.now += dock::kMaxReportGapUs + 1;
        CHECK(run.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(run.feed(kReportUs, true) == 1);
    }

    // Undocking restarts the wait, even on the report that would have asked.
    {
        Run run;
        run.feed(dock::kDockedHoldUs, true);
        CHECK(run.feed(kReportUs, false) == 0);
        CHECK(run.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(run.feed(kReportUs, true) == 1);
    }

    // A disconnect restarts the wait; a reconnect that is still docked is a
    // new session and may ask again after its own two seconds.
    {
        Run run;
        CHECK(run.feed(dock::kDockedHoldUs + kReportUs, true) == 1);
        dock::reset(run.state);
        run.now += 5'000'000;
        CHECK(run.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(run.feed(kReportUs, true) == 1);
        CHECK(run.requests == 2);

        Run partial;
        partial.feed(1'900'000, true);
        dock::reset(partial.state);
        CHECK(partial.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(partial.feed(kReportUs, true) == 1);
    }

    // One request per placement: a gap after the request does not ask again,
    // but lifting and re-docking does.
    {
        Run run;
        CHECK(run.feed(dock::kDockedHoldUs + kReportUs, true) == 1);
        run.now += 5'000'000;
        CHECK(run.feed(10'000'000, true) == 0);
        CHECK(run.feed(kReportUs, false) == 0);
        CHECK(run.feed(dock::kDockedHoldUs + kReportUs, true) == 1);
        CHECK(run.requests == 2);
    }

    // Turning the setting off ends the placement; re-sending it on does not.
    {
        Run run;
        CHECK(run.feed(dock::kDockedHoldUs, true, false) == 0);
        CHECK(run.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(run.feed(kReportUs, true) == 1);
        CHECK(run.feed(10'000'000, true) == 0);
        CHECK(run.feed(kReportUs, true, false) == 0);
        CHECK(run.feed(dock::kDockedHoldUs + kReportUs, true) == 1);
    }

    // The 32-bit microsecond clock wraps during the wait.
    {
        Run run(0xffffffffu - 1'000'000u);
        CHECK(run.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(run.now < 1'000'000u);
        CHECK(run.feed(kReportUs, true) == 1);
        CHECK(run.feed(5'000'000, true) == 0);
    }

    // A gap measured across the wrap still restarts the wait.
    {
        Run run(0xffffffffu - 1'000'000u);
        run.feed(900'000, true);
        run.now += dock::kMaxReportGapUs + 1;
        CHECK(run.now < 0x80000000u);
        CHECK(run.feed(dock::kDockedHoldUs, true) == 0);
        CHECK(run.feed(kReportUs, true) == 1);
    }

    std::puts("dock power off policy checks passed");
    return 0;
}
