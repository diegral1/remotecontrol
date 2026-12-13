#!/usr/bin/env bash
# Black mode (Super+W theme): delegate to Quickshell's own theme-ctl.sh.
#   on  -> apply the "black" wallpaper theme (theme + RGB profile +
#          enter-blackout: save brightness/volume, then both to 0)
#   off -> re-apply the wallpaper that was active before (restores
#          theme/RGB and wakes the blackout)
# Usage: sleep-mode.sh on|off   (run via systemd-run --user scope)
set -u
ACTION="$1"
QS_DIR="$HOME/.config/quickshell"
CTL="$QS_DIR/theme-ctl.sh"
BLACK_WALL="$HOME/Downloads/Imagenes/black.png"
STATE_DIR="/tmp/panel-sleep"
PREV_FILE="$STATE_DIR/prev-wallpaper"

mkdir -p "$STATE_DIR"

case "$ACTION" in
  on)
    if [ -f "$QS_DIR/theme.json" ]; then
      jq -r '.wallpaper // empty' "$QS_DIR/theme.json" > "$PREV_FILE" 2>/dev/null || true
    fi
    exec "$CTL" wallpaper "$BLACK_WALL"
    ;;
  off)
    PREV=""
    [ -s "$PREV_FILE" ] && PREV=$(cat "$PREV_FILE")
    if [ -n "$PREV" ] && [ "$PREV" != "$BLACK_WALL" ] && [ -f "$PREV" ]; then
      exec "$CTL" wallpaper "$PREV"
    fi
    # Fallback: no saved wallpaper — wake the blackout and clear its state.
    "$CTL" wake-blackout
    rm -f "$QS_DIR/blackout-state.json"
    ;;
esac
