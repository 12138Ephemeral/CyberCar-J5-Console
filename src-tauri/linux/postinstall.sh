#!/bin/sh
# The bundled rule gives local users access to USB serial adapters and keeps
# ModemManager away from them. Write it here as well: Tauri's RPM bundler runs
# this script as %pre (before the package payload is unpacked), so relying on
# the packaged copy alone would reload udev too early on a fresh install.
rule=/etc/udev/rules.d/60-cybercar-serial.rules
mkdir -p /etc/udev/rules.d || true
if cat > "$rule.tmp" <<'RULE'
# CyberCar J5 Console: allow local users to access USB serial adapters
# CH340/CH343 (1a86), CP210x (10c4), FTDI (0403) and all USB tty devices
SUBSYSTEM=="tty", ENV{ID_BUS}=="usb", MODE="0666", ENV{ID_MM_DEVICE_IGNORE}="1", ENV{ID_MM_PORT_IGNORE}="1"
SUBSYSTEM=="tty", KERNEL=="ttyACM*", MODE="0666", ENV{ID_MM_DEVICE_IGNORE}="1", ENV{ID_MM_PORT_IGNORE}="1"
SUBSYSTEM=="tty", KERNEL=="ttyUSB*", MODE="0666", ENV{ID_MM_DEVICE_IGNORE}="1", ENV{ID_MM_PORT_IGNORE}="1"
RULE
then
  mv -f "$rule.tmp" "$rule" || true
  chmod 0644 "$rule" 2>/dev/null || true
else
  rm -f "$rule.tmp"
fi

# Ubuntu's BRLTTY package additionally claims generic CH340/CH341 adapters
# (1a86:7523 / 1a86:5523); copy its rule to /etc and comment only those two
# generic IDs, leaving real Braille devices alone.
brltty_etc=/etc/udev/rules.d/85-brltty.rules
brltty_src=""
if [ -f "$brltty_etc" ]; then
  brltty_src="$brltty_etc"
elif [ -f /usr/lib/udev/rules.d/85-brltty.rules ]; then
  brltty_src=/usr/lib/udev/rules.d/85-brltty.rules
elif [ -f /lib/udev/rules.d/85-brltty.rules ]; then
  brltty_src=/lib/udev/rules.d/85-brltty.rules
fi
if [ -n "$brltty_src" ] && grep -Eq '^[[:space:]]*[^#].*(1a86/7523|1a86/5523)' "$brltty_src"; then
  mkdir -p /etc/udev/rules.d || true
  if sed -E '/^[[:space:]]*#/! s/^(.*(1a86\/7523|1a86\/5523).*)$/# Disabled by CyberCar J5 Console: \1/' "$brltty_src" > "$brltty_etc.tmp"; then
    mv -f "$brltty_etc.tmp" "$brltty_etc" || true
    chmod 0644 "$brltty_etc" 2>/dev/null || true
  else
    rm -f "$brltty_etc.tmp"
  fi
fi

# Reload udev rules so the bundled serial-permission rule takes effect immediately.
if command -v udevadm >/dev/null 2>&1; then
  udevadm control --reload-rules >/dev/null 2>&1 || true
  udevadm trigger --subsystem-match=tty >/dev/null 2>&1 || true
fi
exit 0
