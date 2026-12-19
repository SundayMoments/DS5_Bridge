#!/bin/bash
# electron-builder 26.8.1's after-remove.tpl, followed by removing the DS5
# Bridge udev rule that deb-after-install.sh installed.

# Delete the link to the binary
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/usr/bin/${executable}'
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  rm -f "$APPARMOR_PROFILE_DEST"
fi

# DS5 Bridge udev rule.
rm -f /etc/udev/rules.d/70-ds5-bridge.rules
if hash udevadm 2>/dev/null; then
  udevadm control --reload-rules || true
fi
