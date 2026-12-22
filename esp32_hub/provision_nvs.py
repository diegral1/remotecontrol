#!/usr/bin/env python3
"""Generate the hub NVS partition (Wi-Fi + cloud token) without printing secrets.

Reads the currently active Wi-Fi connection (SSID + PSK) from
NetworkManager and ESP_DEVICE_TOKEN from ../.secrets/production.env
(repo root, gitignored), then writes build/hub-nvs.bin (24 KiB, the size
of the `nvs` partition in partitions.csv). The plaintext CSV is deleted
immediately after generation.

Usage:
    python3 provision_nvs.py            # uses active NM Wi-Fi connection
    python3 provision_nvs.py --ssid X --password-stdin

Flash it together with the firmware:
    esptool ... write-flash 0x9000 build/hub-nvs.bin   (plus the usual
    bootloader/partition/app offsets from `idf.py build` output)
"""
import argparse
import csv
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SECRETS = HERE.parent / ".secrets" / "production.env"
OUT_BIN = HERE / "build" / "hub-nvs.bin"
OUT_CSV = Path("/tmp") / "hub-nvs.csv"
GEN = Path.home() / "esp/esp-idf-v6.1.1/components/nvs_flash/nvs_partition_generator/nvs_partition_gen.py"
PY = Path.home() / ".espressif/python_env/idf6.1_py3.14_env/bin/python"


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


def active_wifi():
    r = run(["nmcli", "-t", "-f", "TYPE,NAME", "connection", "show", "--active"])
    for line in r.stdout.splitlines():
        parts = line.split(":", 1)
        if len(parts) == 2 and parts[0] == "802-11-wireless":
            return parts[1]
    return ""


def read_psk(name):
    for prefix in ([], ["sudo", "-n"]):
        r = run(prefix + ["nmcli", "-s", "-g", "802-11-wireless-security.psk",
                          "connection", "show", name])
        if r.returncode == 0 and r.stdout.rstrip("\r\n"):
            return r.stdout.rstrip("\r\n")
    return ""


def read_token(path):
    if not path.exists():
        return ""
    for line in path.read_text().splitlines():
        if line.startswith("ESP_DEVICE_TOKEN="):
            return line.split("=", 1)[1].strip()
    return ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ssid", default="")
    ap.add_argument("--password-stdin", action="store_true",
                    help="read Wi-Fi password from stdin instead of NetworkManager")
    ap.add_argument("--cloud", default="https://remote-control.diegoantv31.workers.dev",
                    help="Cloudflare Worker base URL (no trailing slash)")
    args = ap.parse_args()

    if args.ssid:
        ssid = args.ssid
        psk = sys.stdin.read().rstrip("\r\n") if args.password_stdin else ""
    else:
        name = active_wifi()
        if not name:
            print("FAIL: no active wireless connection")
            return 1
        r = run(["nmcli", "-g", "802-11-wireless.ssid", "connection", "show", name])
        ssid = r.stdout.rstrip("\r\n") or name
        psk = read_psk(name)
    if not psk:
        print("FAIL: could not obtain Wi-Fi password (not printed)")
        return 1

    token = read_token(SECRETS) or read_token(Path.home() / "Projects/remotecontrol/.secrets/production.env")
    if not token:
        print(f"FAIL: ESP_DEVICE_TOKEN not found in {SECRETS}")
        return 1

    rows = [
        ["key", "type", "encoding", "value"],
        ["hub", "namespace", "", ""],
        ["ssid", "data", "string", ssid],
        ["pass", "data", "string", psk],
        ["cloud", "data", "string", args.cloud.rstrip("/")],
        ["token", "data", "string", token],
    ]
    try:
        OUT_BIN.parent.mkdir(parents=True, exist_ok=True)
        with open(OUT_CSV, "w", newline="") as f:
            csv.writer(f).writerows(rows)
        os.chmod(OUT_CSV, 0o600)
        r = run([str(PY), str(GEN), "generate", str(OUT_CSV), str(OUT_BIN), "24576", "--version", "2"])
        if r.returncode != 0:
            print("FAIL: nvs_partition_gen failed")
            print((r.stderr or r.stdout)[-400:])
            return 1
    finally:
        if OUT_CSV.exists():
            OUT_CSV.unlink()

    print(f"OK: NVS generated for SSID '{ssid}' -> {OUT_BIN} ({OUT_BIN.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
