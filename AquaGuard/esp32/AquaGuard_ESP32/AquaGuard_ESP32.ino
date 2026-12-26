// AquaGuard ESP32 firmware
// = your working sensor + L298N pump cycle (logic, pins and timings unchanged)
// + Wi-Fi upload to the AquaGuard dashboard (Flask backend on the laptop).
//
// Everything marked "NEW" is the Wi-Fi addition. Serial output is exactly as
// before.

#include <HTTPClient.h> // NEW
#include <WiFi.h>       // NEW

// --- NEW: WI-FI AND DASHBOARD SETTINGS (edit these three) ---
const char *WIFI_SSID = "Mindsprint 2k26_5G";
const char *WIFI_PASSWORD = "tech@pscmr";
// Laptop IPv4 from `ipconfig`, for example "http://192.168.1.25:5000/upload"
const char *UPLOAD_URL = "http://YOUR_LAPTOP_IPV4:5000/upload";

// --- NEW: NETWORK TIMING (milliseconds) ---
const unsigned long HEARTBEAT_INTERVAL =
    2000; // "I am alive + current stage" during pump phases
const unsigned long WIFI_RETRY_INTERVAL =
    10000; // retry Wi-Fi this often if it drops
const unsigned long HTTP_BACKOFF =
    5000; // after a failed upload, wait before trying again
const int HTTP_TIMEOUT_MS =
    1500; // short, so the network never stalls the pump timing

// --- PIN DEFINITIONS ---
// Analog Sensor Pins (ADC1)
const int PH_PIN = 34;
const int TURB_PIN = 35;
const int TDS_PIN = 32;

// SINGLE L298N Motor Driver Pins (Keep black jumper caps ON ENA & ENB)
// Channel A -> Pump 1 (Drain Sample & Rinse Water)
const int P1_IN1 = 26;
const int P1_IN2 = 27;

// Channel B -> Pump 2 (Distilled Water Rinse)
const int P2_IN3 = 33;
const int P2_IN4 = 19;

// --- TIMING SETTINGS (in milliseconds) ---
const unsigned long READING_DURATION =
    15000; // Total sensor reading window (15 sec)
const unsigned long SAMPLE_INTERVAL =
    1000; // Send readings to laptop every 1 sec
const unsigned long PUMP1_DRAIN_TIME = 5000; // Pump 1 drain duration (5 sec)
const unsigned long PUMP2_RINSE_TIME =
    4000; // Pump 2 distilled rinse duration (4 sec)

// --- ABNORMAL THRESHOLDS (Calibrate for your sensors) ---
const float PH_MIN = 6.5;
const float PH_MAX = 8.5;
const float TURB_MAX_NTU = 50.0;
const float TDS_MAX_PPM = 500.0;

// --- WORKFLOW STATES (Matches Flowchart) ---
enum SystemState {
  STATE_READING,
  STATE_PUMP1_DRAIN,
  STATE_PUMP2_RINSE,
  STATE_PUMP1_FINAL_DRAIN,
  STATE_COMPLETE
};

SystemState currentState = STATE_READING;
unsigned long stateStartTime = 0;
unsigned long lastSampleTime = 0;

// --- NEW: NETWORK STATE ---
unsigned long lastHeartbeatTime = 0;
unsigned long lastWifiAttempt = 0;
unsigned long uploadBlockedUntil = 0;
bool wifiWasConnected = false;

void setup() {
  Serial.begin(115200);

  // Configure L298N Pins
  pinMode(P1_IN1, OUTPUT);
  pinMode(P1_IN2, OUTPUT);
  pinMode(P2_IN3, OUTPUT);
  pinMode(P2_IN4, OUTPUT);

  stopAllPumps();

  // NEW: start Wi-Fi in the background. The sensor cycle does NOT wait for it.
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiAttempt = millis();
  Serial.println("[WIFI] Connecting in the background...");

  // Power ON -> Start Sensors immediately
  Serial.println("\n[POWER ON] Sensors Starting...");
  stateStartTime = millis();
  lastSampleTime = 0;
}

void loop() {
  wifiMaintain(); // NEW

  // --- WORKFLOW STATE MACHINE ---
  switch (currentState) {

  case STATE_READING:
    // "Readings to laptop" -> "Abnormal reading?" -> "Notify on laptop"
    if (millis() - lastSampleTime >= SAMPLE_INTERVAL) {
      lastSampleTime = millis();
      readAndSendSensorData();
    }

    // "Reading time over?" -> NO loops back to readings; YES moves to Pump 1
    if (millis() - stateStartTime >= READING_DURATION) {
      Serial.println(
          "\n[INFO] Reading time over. Pump 1 ON (sucks out the water)...");
      startPump1();
      stateStartTime = millis();
      currentState = STATE_PUMP1_DRAIN;
    }
    break;

  case STATE_PUMP1_DRAIN:
    // "Pump 1 ON: sucks out the water"
    if (millis() - stateStartTime >= PUMP1_DRAIN_TIME) {
      stopPump1();
      Serial.println(
          "[CLEANING] Pump 2 ON (distilled water cleans sensors)...");
      startPump2();
      stateStartTime = millis();
      currentState = STATE_PUMP2_RINSE;
    }
    break;

  case STATE_PUMP2_RINSE:
    // "Pump 2 ON: distilled water cleans sensors"
    if (millis() - stateStartTime >= PUMP2_RINSE_TIME) {
      stopPump2();
      Serial.println("[CLEANING] Pump 1 ON (removes the rinse water)...");
      startPump1();
      stateStartTime = millis();
      currentState = STATE_PUMP1_FINAL_DRAIN;
    }
    break;

  case STATE_PUMP1_FINAL_DRAIN:
    // "Pump 1 ON: removes the rinse water"
    if (millis() - stateStartTime >= PUMP1_DRAIN_TIME) {
      stopPump1();
      Serial.println(
          "[COMPLETE] Cleaning finished. System idle until power OFF.");
      currentState = STATE_COMPLETE;
    }
    break;

  case STATE_COMPLETE:
    // Cycle complete; pumps remain OFF until main power is switched OFF
    break;
  }

  // NEW: outside the reading phase there are no sensor values to send, so send
  // a small "stage" heartbeat. It keeps the dashboard showing "connected" and
  // shows the cleaning progress instead of a false "no reading" warning.
  if (currentState != STATE_READING &&
      millis() - lastHeartbeatTime >= HEARTBEAT_INTERVAL) {
    lastHeartbeatTime = millis();
    postJson("{\"stage\":\"" + String(stageName()) + "\"}");
  }
}

// --- SENSOR READING & LAPTOP SERIAL DISPLAY ---
void readAndSendSensorData() {
  int rawPH = analogRead(PH_PIN);
  int rawTurb = analogRead(TURB_PIN);
  int rawTDS = analogRead(TDS_PIN);

  float voltPH = rawPH * (3.3 / 4095.0);
  float voltTDS = rawTDS * (3.3 / 4095.0);

  // Conversion formulas (adjust offsets during buffer calibration)
  float phValue = 7.0 + ((2.5 - voltPH) / 0.18);
  float tdsValue =
      (133.42 * pow(voltTDS, 3) - 255.86 * pow(voltTDS, 2) + 857.39 * voltTDS) *
      0.5;
  float turbidityNTU = map(rawTurb, 0, 4095, 1000, 0) / 10.0;

  // Send readings to laptop (Serial Monitor at 115200 baud)
  Serial.print("DATA | pH: ");
  Serial.print(phValue, 2);
  Serial.print(" | Turbidity: ");
  Serial.print(turbidityNTU, 1);
  Serial.print(" NTU | TDS: ");
  Serial.print(tdsValue, 0);
  Serial.println(" ppm");

  // NEW: send the same values to the AquaGuard dashboard
  uploadReading(phValue, turbidityNTU, tdsValue);

  // Check "Abnormal reading?"
  bool isAbnormal = false;
  String alertMsg = "ALERT: Abnormal reading detected -> ";

  if (phValue < PH_MIN || phValue > PH_MAX) {
    isAbnormal = true;
    alertMsg += "[pH out of range] ";
  }
  if (turbidityNTU > TURB_MAX_NTU) {
    isAbnormal = true;
    alertMsg += "[High Turbidity] ";
  }
  if (tdsValue > TDS_MAX_PPM) {
    isAbnormal = true;
    alertMsg += "[High TDS] ";
  }

  // "Notify on laptop"
  if (isAbnormal) {
    Serial.println(alertMsg);
  }
}

// --- L298N PUMP CONTROL FUNCTIONS ---
void startPump1() {
  digitalWrite(P1_IN1, HIGH);
  digitalWrite(P1_IN2, LOW);
}

void stopPump1() {
  digitalWrite(P1_IN1, LOW);
  digitalWrite(P1_IN2, LOW);
}

void startPump2() {
  digitalWrite(P2_IN3, HIGH);
  digitalWrite(P2_IN4, LOW);
}

void stopPump2() {
  digitalWrite(P2_IN3, LOW);
  digitalWrite(P2_IN4, LOW);
}

void stopAllPumps() {
  stopPump1();
  stopPump2();
}

// =====================================================================
// NEW: WI-FI AND DASHBOARD UPLOAD
// =====================================================================

// Stage names understood by the AquaGuard backend.
const char *stageName() {
  switch (currentState) {
  case STATE_READING:
    return "READING";
  case STATE_PUMP1_DRAIN:
    return "DRAIN_SAMPLE";
  case STATE_PUMP2_RINSE:
    return "RINSE";
  case STATE_PUMP1_FINAL_DRAIN:
    return "DRAIN_RINSE";
  default:
    return "DONE";
  }
}

// Keeps Wi-Fi connected without ever blocking the sensor/pump cycle.
void wifiMaintain() {
  bool connectedNow = (WiFi.status() == WL_CONNECTED);

  if (connectedNow && !wifiWasConnected) {
    Serial.print("[WIFI] Connected. ESP32 IP: ");
    Serial.println(WiFi.localIP());
  }
  if (!connectedNow && wifiWasConnected) {
    Serial.println("[WIFI] Connection lost. Retrying...");
  }
  wifiWasConnected = connectedNow;

  if (!connectedNow && millis() - lastWifiAttempt >= WIFI_RETRY_INTERVAL) {
    lastWifiAttempt = millis();
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
}

// POST a JSON string to the backend. Short timeouts and a back-off after a
// failure mean an unreachable laptop cannot stretch the pump run times.
bool postJson(const String &json) {
  if (WiFi.status() != WL_CONNECTED)
    return false;
  if (millis() < uploadBlockedUntil)
    return false;

  HTTPClient http;
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.begin(UPLOAD_URL);
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(json);
  http.end();

  if (code == 200)
    return true;

  Serial.print("[WIFI] Upload failed, code ");
  Serial.println(code);
  uploadBlockedUntil = millis() + HTTP_BACKOFF;
  return false;
}

// True for a normal finite number (false for NaN or infinity).
bool validNumber(float v) { return v == v && v > -1e30f && v < 1e30f; }

// Sends the three readings (skipping any that are not a valid number).
void uploadReading(float ph, float turbidity, float tds) {
  String json = "{";
  bool first = true;

  if (validNumber(ph)) {
    json += "\"ph\":" + String(ph, 3);
    first = false;
  }
  if (validNumber(turbidity)) {
    json += String(first ? "" : ",") + "\"turbidity\":" + String(turbidity, 3);
    first = false;
  }
  if (validNumber(tds)) {
    json += String(first ? "" : ",") + "\"tds\":" + String(tds, 3);
    first = false;
  }

  json += String(first ? "" : ",") + "\"stage\":\"READING\"}";
  postJson(json);
}
