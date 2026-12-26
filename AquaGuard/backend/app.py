# -*- coding: utf-8 -*-
from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS
from datetime import datetime, timezone
from collections import deque
import math
import os

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND_DIR = os.path.join(BASE_DIR, "frontend")

app = Flask(__name__, static_folder=None)
CORS(app)

latest = None
last_received = None
history = deque(maxlen=120)
alerts = deque(maxlen=30)
thresholds = {
    "ph": {"normal_min": None, "normal_max": None, "critical_min": None, "critical_max": None},
    "turbidity": {"normal_min": None, "normal_max": None, "critical_min": None, "critical_max": None},
    "tds": {"normal_min": None, "normal_max": None, "critical_min": None, "critical_max": None},
}
units = {"ph": "", "turbidity": "సెన్సార్ చదువు", "tds": "సెన్సార్ చదువు"}
previous_status = None
device_stage = None

# Stages reported by the ESP32 (see esp32/AquaGuard_ESP32). Cleaning stages have no valid readings.
STAGE_LABELS = {
    "READING": "రీడింగ్ తీసుకుంటున్నాం",
    "DRAIN_SAMPLE": "నమూనా నీటిని తీసివేస్తున్నాం",
    "RINSE": "డిస్టిల్డ్ నీటితో సెన్సార్లు శుభ్రం అవుతున్నాయి",
    "DRAIN_RINSE": "శుభ్రం చేసిన నీటిని తీసివేస్తున్నాం",
    "DONE": "శుభ్రం పూర్తయింది",
}
CLEANING_STAGES = {"DRAIN_SAMPLE", "RINSE", "DRAIN_RINSE"}

PARAM_NAMES = {
    "ph": "నీటి స్వభావం (pH)",
    "turbidity": "నీటి మసక స్థాయి",
    "tds": "నీటిలో కరిగిన పదార్థాలు (TDS)",
}


def utc_now():
    return datetime.now(timezone.utc)


def iso_now():
    return utc_now().isoformat()


def finite_number(value):
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def thresholds_configured():
    for name in ("ph", "turbidity", "tds"):
        bounds = thresholds[name]
        if bounds["normal_min"] is None or bounds["normal_max"] is None:
            return False
    return True


def connected():
    if last_received is None:
        return False
    elapsed = (utc_now() - last_received).total_seconds()
    return elapsed <= 15


def outside(value, normal_min, normal_max, critical_min, critical_max):
    if value is None:
        return None
    if critical_min is not None and value < critical_min:
        return "critical"
    if critical_max is not None and value > critical_max:
        return "critical"
    if normal_min is not None and value < normal_min:
        return "warning"
    if normal_max is not None and value > normal_max:
        return "warning"
    return "normal"


def status_details():
    is_connected = connected()
    if not is_connected:
        return {
            "status": "connection",
            "heading": "రీడింగ్ అందడం లేదు!",
            "message": "ప్రస్తుతం సెన్సార్ నుంచి సమాచారం అందడం లేదు. కనెక్షన్‌ను తనిఖీ చేయండి.",
            "parameters": {},
        }

    if device_stage in CLEANING_STAGES:
        return {
            "status": "cleaning",
            "heading": "సెన్సార్లను శుభ్రం చేస్తున్నాం",
            "message": "పరీక్ష పూర్తయింది. నమూనా నీటిని తీసివేసి, డిస్టిల్డ్ నీటితో సెన్సార్లను శుభ్రం చేస్తున్నాము. ఇప్పుడు కనిపిస్తున్న విలువలు చివరి పరీక్ష రీడింగ్స్.",
            "parameters": {name: "cleaning" for name in ("ph", "turbidity", "tds")},
        }

    if latest is None:
        return {
            "status": "connection",
            "heading": "రీడింగ్ అందడం లేదు!",
            "message": "ప్రస్తుతం సెన్సార్ నుంచి సమాచారం అందడం లేదు. కనెక్షన్‌ను తనిఖీ చేయండి.",
            "parameters": {},
        }

    parameter_statuses = {}
    missing = []
    for name in ("ph", "turbidity", "tds"):
        value = latest.get(name)
        if value is None:
            missing.append(name)
            parameter_statuses[name] = "missing"
        elif thresholds_configured():
            b = thresholds[name]
            parameter_statuses[name] = outside(value, b["normal_min"], b["normal_max"], b["critical_min"], b["critical_max"])
        else:
            parameter_statuses[name] = "unconfigured"

    if missing:
        return {
            "status": "sensor_issue",
            "heading": "రీడింగ్ అందడం లేదు!",
            "message": "కొన్ని సెన్సార్ రీడింగ్స్ అందలేదు. సెన్సార్ కనెక్షన్‌ను తనిఖీ చేయండి.",
            "parameters": parameter_statuses,
        }

    if not thresholds_configured():
        return {
            "status": "threshold_pending",
            "heading": "పరిస్థితి అంచనా వేయబడలేదు",
            "message": "పరిస్థితిని అంచనా వేయడానికి పరిమితులు సెట్ చేయాలి.",
            "parameters": parameter_statuses,
        }

    if "critical" in parameter_statuses.values():
        abnormal = [name for name, state in parameter_statuses.items() if state == "critical"]
        return {
            "status": "critical",
            "heading": "ప్రమాద హెచ్చరిక!",
            "message": "మీ చెరువులో నీటి పరిస్థితిలో గణనీయమైన మార్పు కనిపిస్తోంది. " +
                       "ప్రభావిత పరిమాణం: " + ", ".join(PARAM_NAMES[name] for name in abnormal) +
                       ". వెంటనే పరిశీలించండి. అవసరమైతే ఆక్వాకల్చర్ నిపుణుల సలహా తీసుకోండి.",
            "parameters": parameter_statuses,
        }

    if "warning" in parameter_statuses.values():
        abnormal = [name for name, state in parameter_statuses.items() if state == "warning"]
        return {
            "status": "warning",
            "heading": "హెచ్చరిక!",
            "message": "మీ చెరువులో నీటిలో కొంత మార్పు కనిపిస్తోంది. " +
                       "ప్రభావిత పరిమాణం: " + ", ".join(PARAM_NAMES[name] for name in abnormal) +
                       ". దయచేసి చెరువును పరిశీలించండి.",
            "parameters": parameter_statuses,
        }

    if previous_status in ("warning", "critical", "sensor_issue", "connection"):
        return {
            "status": "recovery",
            "heading": "మంచి వార్త!",
            "message": "ప్రస్తుత గమనిస్తున్న నీటి రీడింగ్స్ మళ్లీ సాధారణ స్థాయికి వచ్చాయి.",
            "parameters": parameter_statuses,
        }

    return {
        "status": "normal",
        "heading": "అన్నీ బాగున్నాయి!",
        "message": "నమస్కారం! మీ చెరువులో ప్రస్తుతం గమనిస్తున్న నీటి పరిస్థితులు సాధారణంగా ఉన్నాయి. ఆందోళన చెందాల్సిన అవసరం లేదు. ఇలాగే నీటిని గమనిస్తూ ఉండండి.",
        "parameters": parameter_statuses,
    }


def record_status_change(details):
    global previous_status
    status = details["status"]
    if status == "cleaning":
        return  # routine cleaning is shown on the card but is not logged as an alert
    if status != previous_status:
        alerts.appendleft({
            "timestamp": iso_now(),
            "status": status,
            "heading": details["heading"],
            "message": details["message"],
        })
        previous_status = status


@app.route("/")
def index():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.route("/<path:filename>")
def frontend_files(filename):
    if os.path.isfile(os.path.join(FRONTEND_DIR, filename)):
        return send_from_directory(FRONTEND_DIR, filename)
    return jsonify({"error": "Not found"}), 404


@app.route("/health")
def health():
    return jsonify({"ok": True, "status": "running"})


@app.route("/upload", methods=["POST"])
def upload():
    global latest, last_received, device_stage
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"ok": False, "error": "JSON object కావాలి"}), 400

    parsed = {}
    invalid_fields = []
    for name in ("ph", "turbidity", "tds"):
        if name in payload:
            value = finite_number(payload[name])
            if value is None:
                invalid_fields.append(name)
            else:
                parsed[name] = value

    # Optional "stage" from the ESP32. A stage-only payload is a heartbeat: it keeps the
    # device "connected" during pump/cleaning phases when no valid sensor values exist.
    stage = payload.get("stage")
    stage_valid = isinstance(stage, str) and stage in STAGE_LABELS

    if not parsed and not stage_valid:
        return jsonify({"ok": False, "error": "సరైన సెన్సార్ విలువలు ఏదీ అందలేదు", "invalid_fields": invalid_fields}), 400

    now = utc_now()
    last_received = now
    if stage_valid:
        device_stage = stage

    if parsed:
        latest = {name: parsed.get(name) for name in ("ph", "turbidity", "tds")}
        history.append({"timestamp": now.isoformat(), **latest})

    return jsonify({"ok": True, "received": parsed, "invalid_fields": invalid_fields,
                    "stage": stage if stage_valid else None, "timestamp": now.isoformat()})


@app.route("/readings")
def readings():
    details = status_details()
    record_status_change(details)
    is_connected = connected()
    return jsonify({
        "latest": latest if is_connected and latest is not None else None,
        "timestamp": last_received.isoformat() if last_received else None,
        "stage": device_stage if is_connected else None,
        "stage_label": STAGE_LABELS.get(device_stage) if is_connected else None,
        "connected": is_connected,
        "status": details["status"],
        "heading": details["heading"],
        "message": details["message"],
        "parameter_statuses": details["parameters"],
        "thresholds_configured": thresholds_configured(),
        "thresholds": thresholds,
        "units": units,
        "alerts": list(alerts),
        "history": list(history),
    })


@app.route("/settings", methods=["GET", "POST"])
def settings():
    if request.method == "GET":
        return jsonify({"thresholds": thresholds, "units": units})

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"ok": False, "error": "JSON object కావాలి"}), 400

    incoming = payload.get("thresholds", payload)
    for name in ("ph", "turbidity", "tds"):
        if name not in incoming:
            continue
        bounds = incoming[name]
        if not isinstance(bounds, dict):
            return jsonify({"ok": False, "error": f"{name} పరిమితులు సరైన రూపంలో లేవు"}), 400
        for key in ("normal_min", "normal_max", "critical_min", "critical_max"):
            if key in bounds:
                value = bounds[key]
                thresholds[name][key] = None if value in (None, "") else finite_number(value)

    unit_payload = payload.get("units", {})
    if isinstance(unit_payload, dict):
        for name in ("ph", "turbidity", "tds"):
            if name in unit_payload:
                units[name] = str(unit_payload[name])[:30]

    global previous_status
    previous_status = status_details()["status"]
    return jsonify({"ok": True, "thresholds": thresholds, "units": units,
                    "thresholds_configured": thresholds_configured()})


@app.route("/chat", methods=["POST"])
def chat():
    payload = request.get_json(silent=True) or {}
    text = str(payload.get("text", "")).strip()
    if not text:
        return jsonify({"ok": False, "error": "ప్రశ్న ఇవ్వండి"}), 400

    q = text.lower()
    details = status_details()
    connected_now = connected()

    if not connected_now or latest is None:
        answer = "ప్రస్తుతం సెన్సార్ నుంచి తాజా రీడింగ్ అందలేదు. సెన్సార్ మరియు Wi-Fi కనెక్షన్‌ను తనిఖీ చేయండి."
    elif any(word in q for word in ("ఇప్పుడు", "ఏం చేయాలి", "ఏము చేయాలి", "చేయాలి", "చెరువు", "పరిస్థితి", "స్థితి", "ఎలా ఉంది")):
        if details["status"] == "threshold_pending":
            answer = "ప్రస్తుతం కొన్ని రీడింగ్స్ అందాయి, కానీ పరిస్థితి అంచనా వేయడానికి పరిమితులు సెట్ చేయాలి. కనీసం pH, మసక స్థాయి మరియు కరిగిన పదార్థాల సాధారణ మరియు ప్రమాద పరిమితులను ధృవీకరించిన మార్గదర్శకంతో సెట్ చేయండి."
        else:
            answer = details["message"]
    elif "ph" in q or "పీహెచ్" in q or "స్వభావం" in q:
        value = latest.get("ph")
        answer = "నీరు ఎక్కువ పుల్లగా ఉందా లేదా క్షారంగా ఉందా అని తెలుసుకోవడానికి ఉపయోగించే కొలతను pH అంటారు."
        if value is not None:
            answer += f" ప్రస్తుతం అందిన pH రీడింగ్ {value:g}."
    elif any(word in q for word in ("మసక", "మురికి", "turbidity", "టర్బిడిటీ")):
        value = latest.get("turbidity")
        answer = "నీరు ఎక్కువగా మసకగా ఉంటే నీటి పరిస్థితులు మారవచ్చు. దయచేసి చెరువును పరిశీలించండి."
        if value is not None:
            unit = units["turbidity"]
            answer += f" ప్రస్తుతం అందిన మసక-స్థాయి రీడింగ్ {value:g} {unit}."
    elif any(word in q for word in ("tds", "లవణ", "కరిగిన", "పదార్థ")):
        value = latest.get("tds")
        answer = "TDS అంటే నీటిలో కరిగి ఉన్న లవణాలు మరియు ఇతర కరిగిన పదార్థాల పరిమాణాన్ని సూచించే సెన్సార్ కొలత. TDS‌ను నేరుగా ఉప్పునిల్వగా భావించకూడదు."
        if value is not None:
            unit = units["tds"]
            answer += f" ప్రస్తుతం అందిన రీడింగ్ {value:g} {unit}."
    elif any(word in q for word in ("ఎందుకు", "హెచ్చరిక", "ప్రమాద")):
        answer = details["message"] if not details["status"] in ("normal", "threshold_pending") else "ప్రస్తుత గమనించిన రీడింగ్స్ ప్రకారం హెచ్చరిక స్థాయి గుర్తించబడలేదు."
    else:
        answer = "దయచేసి ప్రశ్నను స్పష్టంగా అడగండి. pH, నీటి మసక స్థాయి, కరిగిన పదార్థాలు లేదా ఇప్పటి చెరువు పరిస్థితి గురించి అడగవచ్చు. కచ్చితమైన రసాయన చికిత్సల గురించి నేను సిఫార్సు చేయను."

    return jsonify({"ok": True, "answer": answer})


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=True)
