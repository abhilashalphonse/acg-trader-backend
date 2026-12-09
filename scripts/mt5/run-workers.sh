#!/usr/bin/env bash
set -euo pipefail

config=${1:?bridge configuration file required}
IFS= read -r broker_server < "$config"
broker_symbols=$(sed -n '2p' "$config")
python_exe=${MT5_WINE_PYTHON:-/var/lib/acg-mt5/python/python.exe}
script=${MT5_BRIDGE_SCRIPT:-'Z:\pilot\bridge.py'}
terminal=${MT5_TERMINAL_PATH:-'C:\ACG\MT5\terminal64.exe'}

worker() {
    local lane=$1 port=$2
    while true; do
        wine "$python_exe" "$script" --terminal "$terminal" --server "$broker_server" \
            --symbols "$broker_symbols" --lane "$lane" --port "$port" || true
        sleep 1
    done
}

worker live "${MT5_LIVE_PORT:-8765}" &
live=$!
worker history "${MT5_HISTORY_PORT:-8766}" &
history=$!
trap 'kill "$live" "$history" 2>/dev/null || true' EXIT
trap 'exit 143' TERM HUP INT
wait -n "$live" "$history"
