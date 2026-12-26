"""Pretend to be the ESP32 so you can test the dashboard without hardware.

Usage (with Flask running):
    py backend/simulate_esp32.py
    py backend/simulate_esp32.py http://192.168.1.25:5000/upload

It sends one full cycle with the same timings as the firmware: 15 s of readings
(pH drifts high near the end so you can see an alert), then the three pump stages,
then DONE heartbeats. Press Ctrl+C to stop. The values are test data only.
"""
import json
import sys
import time
import urllib.request

URL = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:5000/upload"
READING_S, DRAIN_S, RINSE_S = 15, 5, 4


def post(body):
    request = urllib.request.Request(
        URL, data=json.dumps(body).encode("utf-8"), headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=3) as response:
            return response.status
    except Exception as error:  # keep running if the server is briefly unreachable
        return f"failed ({error})"


def stage(name, seconds):
    for _ in range(seconds):
        print(f"{name:13} -> {post({'stage': name})}")
        time.sleep(1)


print(f"Sending to {URL}")
for second in range(READING_S):
    ph = 7.6 + second * 0.12          # drifts from 7.6 up to about 9.3
    body = {"ph": round(ph, 2), "turbidity": 20 + second, "tds": 300 + second * 5, "stage": "READING"}
    print(f"READING      -> {post(body)}  {body}")
    time.sleep(1)

stage("DRAIN_SAMPLE", DRAIN_S)
stage("RINSE", RINSE_S)
stage("DRAIN_RINSE", DRAIN_S)

print("Cycle complete. Sending DONE heartbeats (Ctrl+C to stop).")
while True:
    print(f"{'DONE':13} -> {post({'stage': 'DONE'})}")
    time.sleep(2)
