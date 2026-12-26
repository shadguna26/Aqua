# ఆక్వాగార్డ్

AquaGuard is a local Flask and browser dashboard for live ESP32 water-quality readings. In this version the ESP32 sketch includes your working sensor and L298N pump cycle, and it sends the readings and the cleaning progress to the dashboard over Wi-Fi.

## Project structure

- `backend/app.py`: Flask API, status calculation, settings, history and Telugu rule chatbot
- `backend/simulate_esp32.py`: pretends to be the ESP32 so you can test the dashboard without hardware
- `backend/requirements.txt`: Python dependencies
- `frontend/`: Telugu dashboard, polling, voice and microphone integration
- `esp32/AquaGuard_ESP32/AquaGuard_ESP32.ino`: your working firmware plus the Wi-Fi upload (open this folder in Arduino IDE)

## What changed in this version

- **ESP32 sketch:** your sensor reading, thresholds, timings, pins and pump state machine are unchanged. Added: non-blocking Wi-Fi, a JSON upload of every reading, and a small stage heartbeat during the pump phases. Serial output is the same as before.
- **Backend:** `/upload` now accepts an optional `"stage"` field. A payload with only a stage is a heartbeat. `/readings` returns `stage` and `stage_label`. A new `cleaning` status is shown while the pumps are draining or rinsing. Cleaning is not logged as an alert.
- **Dashboard:** shows the current stage, and a blue "cleaning" state instead of a false "no reading" warning during the pump phases.
- The old `esp32/wifi_integration_example.ino` is replaced by the new sketch.

## Install and start

1. Open PowerShell in the AquaGuard folder.
2. Install Python dependencies:

```powershell
py -m pip install -r backend/requirements.txt
```

3. Start Flask:

```powershell
py backend/app.py
```

4. Open `http://localhost:5000` in a laptop browser.

The frontend and backend run on the same origin, so no separate frontend server is required. Flask listens on all network interfaces, allowing the ESP32 to connect through your Wi-Fi network.

## Connect the ESP32 to the dashboard

1. **Join one network.** Put the laptop and the ESP32 on the same 2.4 GHz Wi-Fi network or phone hotspot. The ESP32 cannot join 5 GHz networks.
2. **Find the laptop IPv4 address.** Run `ipconfig` and copy the `IPv4 Address` of the active Wi-Fi or hotspot adapter, for example `192.168.1.25`.
3. **Start Flask** (`py backend/app.py`) and leave it running.
4. **Allow the connection.** When Windows Firewall asks, allow Python on the private network. If it did not ask, allow inbound TCP port 5000.
5. **Check from another device.** On a phone on the same Wi-Fi, open `http://LAPTOP_IPV4:5000/health`. You should see `{"ok":true,"status":"running"}`. If not, fix the network or firewall first.
6. **Edit the sketch.** Open `esp32/AquaGuard_ESP32/AquaGuard_ESP32.ino` and set the three values at the top:

```cpp
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* UPLOAD_URL    = "http://192.168.1.25:5000/upload";
```

7. **Upload** the sketch (board: ESP32 Dev Module) and open the Serial Monitor at 115200 baud. You should see `[WIFI] Connected. ESP32 IP: ...` within a few seconds, then the usual `DATA | ...` lines.
8. **Set the thresholds** in the dashboard (see "Configure thresholds" below). Until you do, the dashboard shows the "set the limits" message.

The sensor cycle never waits for Wi-Fi. If Wi-Fi or the laptop is unavailable, the ESP32 keeps reading and running the pumps, and retries in the background.

## What the dashboard receives

During the 15-second reading window the ESP32 sends one reading per second:

```json
{"ph":7.8,"turbidity":120.0,"tds":850.0,"stage":"READING"}
```

During the pump phases there are no valid sensor values, so it sends a heartbeat every 2 seconds:

```json
{"stage":"DRAIN_SAMPLE"}
```

Stages: `READING`, `DRAIN_SAMPLE`, `RINSE`, `DRAIN_RINSE`, `DONE`. While the stage is a pump phase, the dashboard shows the "cleaning" state and keeps the last readings on the cards, labelled as the last test. Heartbeats are not added to the history chart.

## Test without hardware

With Flask running, in a second PowerShell window:

```powershell
py backend/simulate_esp32.py
```

It sends one full cycle with the same timings as the firmware, with pH drifting high near the end of the reading window so you can see an alert. Set the thresholds first.

## Test the API

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:5000/upload -ContentType "application/json" -Body '{"ph":7.8,"turbidity":120,"tds":850,"stage":"READING"}'
Invoke-RestMethod -Method Post -Uri http://localhost:5000/upload -ContentType "application/json" -Body '{"stage":"RINSE"}'
Invoke-RestMethod -Uri http://localhost:5000/readings
Invoke-RestMethod -Uri http://localhost:5000/health
```

Stop uploads for at least 15 seconds to verify the disconnected state. Send `{"ph":"invalid","turbidity":120}` to verify partial invalid handling. Send `{}` or `{"stage":"NOPE"}` to verify the 400 response.

## Configure thresholds

Open the gear button in the dashboard. Enter the normal and critical bounds for pH, turbidity and TDS. Enter sensor units only after calibration and verification:

- Do not call raw readings NTU unless the turbidity sensor is calibrated for NTU.
- Do not show ppm for TDS unless the sensor and calibration provide ppm.
- TDS is not a direct measurement of salinity.
- Until every parameter has normal minimum and maximum values configured, the dashboard deliberately shows: **పరిస్థితిని అంచనా వేయడానికి పరిమితులు సెట్ చేయాలి.**

To match the alert limits in your firmware (pH 6.5 to 8.5, turbidity up to 50, TDS up to 500), enter those as the normal ranges, with 0 as the minimum for turbidity and TDS. These are demonstration values taken from the sketch, not aquaculture recommendations. Use only thresholds and units approved by verified aquaculture guidance and sensor calibration. The three sensors do not prove that an entire pond is safe.

Settings, history and alerts are kept in memory only. Restarting Flask clears them, so re-enter the thresholds after every restart.

## Troubleshooting

- **`[WIFI] Upload failed, code -1`:** the laptop cannot be reached. Check `UPLOAD_URL`, that Flask is running, the firewall rule for port 5000, and that both devices are on the same network. Hotspots and routers with "guest" or "client isolation" block device-to-device traffic.
- **Laptop IP changed:** the IPv4 address changes when you switch networks or restart a hotspot. Update `UPLOAD_URL` and upload again.
- **`[WIFI]` never shows Connected:** check the SSID and password (case-sensitive) and that the network is 2.4 GHz.
- **Upload code 400:** the payload had no valid values and no valid stage.
- **Dashboard shows no reading after a while:** the ESP32 has stopped sending (power, Wi-Fi) or the Flask server was restarted. Heartbeats arrive every 2 seconds in every stage, including `DONE`.
- **Cards show "పరిమితులు లేవు":** thresholds are not set yet.
- **Slow pump timing:** uploads use short timeouts (1.5 s) and a 5 s back-off so a missing laptop cannot stretch the pump times. Do not raise those values.

## Voice and microphone

Use Chrome or Edge for the best Telugu speech support.

1. Open `http://localhost:5000` over localhost or an allowed private-network address.
2. Click **కాలాన్ని ప్రారంభించండి** to enable browser audio. Browser audio requires user interaction.
3. Allow microphone permission for the microphone button.
4. If a Telugu `te-IN` voice or speech-recognition engine is unavailable, the interface reports it or falls back to text input.
5. Microphone recognition is `te-IN`; text chat remains available on every browser.

## Full-screen demonstration

Press `F11` for browser full-screen mode. Keep the laptop on screen, ensure the Flask server remains running, and verify that Windows privacy/network permissions permit microphone access and private-network communication.

## Backend configurable URL

The dashboard stores the backend URL in browser local storage. Open the settings dialog and set it to `http://LAPTOP_IPV4:5000` when opening the frontend from another device. The default is the current page origin.

## Safety and scope

AquaGuard only summarizes the configured readings and general next steps. It does not recommend chemical treatments or dosages and does not replace expert aquaculture advice.
