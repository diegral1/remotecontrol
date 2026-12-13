#!/usr/bin/env bash
# Black mode (Super+W theme): delegate to Quickshell's own theme-ctl.sh.
#   on  -> remember the current wallpaper (unless black is already
#          active), then apply the "black" wallpaper theme
#          (theme + RGB profile + enter-blackout: save
#          brightness/volume, then both to 0)
#   off -> re-apply the wallpaper that was active before (restores
#          theme/RGB and wakes the blackout)
# Usage: sleep-mode.sh on|off   (run via systemd-run --user scope)
set -u
ACTION="$1"
QS_DIR="$HOME/.config/quickshell"
CTL="$QS_DIR/theme-ctl.sh"
BLACK_WALL="$HOME/Downloads/Imagenes/black.png"
FALLBACK_WALL="$HOME/Downloads/Imagenes/transparent.jpg"
STATE_DIR="/tmp/panel-sleep"
PREV_FILE="$STATE_DIR/prev-wallpaper"

mkdir -p "$STATE_DIR"

case "$ACTION" in
  on)
    # Remember the pre-black wallpaper, but never overwrite it with
    # black.png itself (double-ON would lose the way back).
    cur_name=$(jq -r '.name // empty' "$QS_DIR/theme.json" 2>/dev/null || true)
    cur_wall=$(jq -r '.wallpaper // empty' "$QS_DIR/theme.json" 2>/dev/null || true)
    if [ "$cur_name" != "black" ] && [ -n "$cur_wall" ] && [ "$cur_wall" != "$BLACK_WALL" ]; then
      printf '%s' "$cur_wall" > "$PREV_FILE"
    fi
    exec "$CTL" wallpaper "$BLACK_WALL"
    ;;
  off)
    PREV=""
    [ -s "$PREV_FILE" ] && PREV=$(cat "$PREV_FILE")
    if [ -n "$PREV" ] && [ "$PREV" != "$BLACK_WALL" ] && [ -f "$PREV" ]; then
      exec "$CTL" wallpaper "$PREV"
    fi
    if [ -f "$FALLBACK_WALL" ]; then
      exec "$CTL" wallpaper "$FALLBACK_WALL"
    fi
    # Last resort: wake the blackout (brightness/volume) and clear state.
    "$CTL" wake-blackout
    rm -f "$QS_DIR/blackout-state.json"
    ;;
esac
