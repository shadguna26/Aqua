const DEFAULT_API = window.location.origin;
let apiBase = (localStorage.getItem("aquaguard_api_base") || DEFAULT_API).replace(/\/$/, "");
let muted = false;
let voiceEnabled = false;
let lastAnnouncement = "";
let lastStatus = null;
let recognition = null;
let latestDataCache = null;
let chartPointsCache = [];
const numericDisplayState = { ph: null, turbidity: null, tds: null };
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * 26; // 163.36

const $ = (id) => document.getElementById(id);

const prefersReducedMotion = () =>
  window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------------- Theme Management (Daylight / Night) ---------------- */
function getActiveTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  try {
    localStorage.setItem("aquaguard_theme", theme);
  } catch (e) {}
  const toggle = $("themeToggle");
  if (toggle) {
    toggle.setAttribute("aria-pressed", theme === "dark" ? "true" : "false");
  }
  if (latestDataCache) {
    drawHistory(latestDataCache.history || []);
  } else {
    drawHistory([]);
  }
}

function initThemeToggle() {
  const toggle = $("themeToggle");
  if (!toggle) return;
  toggle.setAttribute("aria-pressed", getActiveTheme() === "dark" ? "true" : "false");
  toggle.addEventListener("click", () => {
    applyTheme(getActiveTheme() === "dark" ? "light" : "dark");
  });
}

/* ---------------- Formatting Helpers ---------------- */
function bubble(text, role) {
  const message = document.createElement("div");
  message.className = `chat-bubble ${role}`;
  message.textContent = text;
  $("chatMessages").appendChild(message);
  $("chatMessages").scrollTop = $("chatMessages").scrollHeight;
}

function teluguNumber(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "--";
  return Number(value).toLocaleString("te-IN", { maximumFractionDigits: 2 });
}

function teluguTime(iso) {
  if (!iso) return "--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--";
  return date.toLocaleString("te-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function statusLabel(state) {
  return {
    normal: "సాధారణం",
    warning: "హెచ్చరిక",
    critical: "ప్రమాద హెచ్చరిక",
    missing: "రీడింగ్ లేదు",
    unconfigured: "పరిమితులు లేవు",
    cleaning: "శుభ్రం అవుతోంది",
    grey: "కనెక్షన్ సమస్య",
  }[state] || "తనిఖీ చేయాలి";
}

function animateNumericValue(elementId, key, target) {
  const el = $(elementId);
  if (!el) return;
  if (target === null || target === undefined || Number.isNaN(Number(target))) {
    numericDisplayState[key] = null;
    el.textContent = "--";
    return;
  }
  const end = Number(target);
  const start = numericDisplayState[key];
  if (start === null || prefersReducedMotion() || Math.abs(end - start) < 0.001) {
    numericDisplayState[key] = end;
    el.textContent = teluguNumber(end);
    return;
  }
  const duration = 420;
  const startTime = performance.now();
  function step(now) {
    const progress = Math.min((now - startTime) / duration, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = start + (end - start) * eased;
    el.textContent = teluguNumber(current);
    if (progress < 1) {
      requestAnimationFrame(step);
    } else {
      numericDisplayState[key] = end;
      el.textContent = teluguNumber(end);
    }
  }
  requestAnimationFrame(step);
}

function updateGauge(gaugeId, pctId, field, value, thresholds, state) {
  const circle = $(gaugeId);
  const pctEl = $(pctId);
  if (!circle || !pctEl) return;

  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    circle.style.strokeDashoffset = GAUGE_CIRCUMFERENCE;
    pctEl.textContent = "--";
    return;
  }

  const num = Number(value);
  let ratio = 0;
  const b = thresholds?.[field];
  if (field === "ph") {
    ratio = Math.max(0, Math.min(1, num / 14));
  } else if (b && b.critical_max) {
    ratio = Math.max(0.05, Math.min(1, num / b.critical_max));
  } else if (b && b.normal_max) {
    ratio = Math.max(0.05, Math.min(1, num / (b.normal_max * 1.5)));
  } else {
    const fallbackMax = field === "turbidity" ? 200 : 1500;
    ratio = Math.max(0.05, Math.min(1, num / fallbackMax));
  }

  const offset = GAUGE_CIRCUMFERENCE * (1 - ratio);
  circle.style.strokeDashoffset = offset.toFixed(2);
  pctEl.textContent = `${Math.round(ratio * 100)}%`;

  if (state === "critical") {
    circle.style.stroke = "var(--red)";
  } else if (state === "warning") {
    circle.style.stroke = "var(--yellow)";
  } else if (state === "cleaning") {
    circle.style.stroke = "var(--aqua)";
  } else {
    circle.style.stroke = "";
  }
}

function updateThresholdInfo(field, thresholds, unitLabel = "") {
  const infoEl = $(`${field}ThresholdInfo`);
  if (!infoEl) return;
  const b = thresholds?.[field];
  if (!b || b.normal_min === null || b.normal_max === null) {
    infoEl.textContent = "పరిమితులు ఇంకా సెట్ చేయలేదు. గేర్ బటన్ ద్వారా సెట్ చేయండి.";
    return;
  }
  const u = unitLabel ? ` ${unitLabel}` : "";
  const critText =
    b.critical_min !== null || b.critical_max !== null
      ? ` | ప్రమాదం: ${b.critical_min ?? "--"} - ${b.critical_max ?? "--"}${u}`
      : "";
  infoEl.textContent = `సాధారణ పరిధి: ${b.normal_min} - ${b.normal_max}${u}${critText}`;
}

function setSensor(cardId, valueId, stateId, key, value, state, thresholds, unit = "") {
  animateNumericValue(valueId, key, value);
  $(stateId).textContent = statusLabel(state);
  $(stateId).className = `sensor-state ${state || "grey"}`;
  if (unit) {
    const unitElement = $(`${valueId.replace("Value", "Unit")}`);
    if (unitElement) unitElement.textContent = unit;
  }
  updateGauge(`${key}Gauge`, `${key}Pct`, key, value, thresholds, state);
  updateThresholdInfo(key, thresholds, unit);
}

/* ---------------- Interactive History Chart ---------------- */
function drawHistory(history) {
  const canvas = $("historyChart");
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const styles = getComputedStyle(document.documentElement);
  const gridColor = styles.getPropertyValue("--chart-grid").trim() || "rgba(14,116,144,0.12)";
  const textColor = styles.getPropertyValue("--chart-text").trim() || "#668087";
  const cBlue = styles.getPropertyValue("--blue").trim() || "#0e7490";
  const cAqua = styles.getPropertyValue("--aqua").trim() || "#06b6d4";
  const cGreen = styles.getPropertyValue("--green").trim() || "#10b981";

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  for (let i = 1; i < 5; i++) {
    const y = (i * rect.height) / 5;
    ctx.beginPath();
    ctx.moveTo(24, y);
    ctx.lineTo(rect.width - 10, y);
    ctx.stroke();
  }

  chartPointsCache = [];

  if (!history || history.length < 2) {
    ctx.fillStyle = textColor;
    ctx.font = "12px 'Noto Sans Telugu', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("తగిన చరిత్ర ఇంకా అందలేదు", rect.width / 2, rect.height / 2);
    return;
  }

  const padLeft = 24;
  const padRight = 10;
  const padTop = 14;
  const padBottom = 14;
  const plotW = rect.width - padLeft - padRight;
  const plotH = rect.height - padTop - padBottom;

  history.forEach((item, index) => {
    const x = padLeft + (index * plotW) / Math.max(history.length - 1, 1);
    chartPointsCache.push({ x, item });
  });

  const fields = [
    ["ph", cBlue],
    ["turbidity", cAqua],
    ["tds", cGreen],
  ];

  fields.forEach(([field, color]) => {
    const values = history.map((item) => item[field]).filter((v) => v !== null && v !== undefined);
    if (values.length < 2) return;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;

    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();

    let started = false;
    let lastX = padLeft;
    let firstX = padLeft;
    history.forEach((item, index) => {
      const value = item[field];
      if (value === null || value === undefined) return;
      const x = padLeft + (index * plotW) / Math.max(history.length - 1, 1);
      const y = rect.height - padBottom - ((value - min) / span) * plotH;
      if (!started) {
        ctx.moveTo(x, y);
        firstX = x;
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
      lastX = x;
    });
    ctx.stroke();

    // Subtle gradient fill under curve
    if (started) {
      ctx.lineTo(lastX, rect.height - padBottom);
      ctx.lineTo(firstX, rect.height - padBottom);
      ctx.closePath();
      ctx.save();
      ctx.globalAlpha = 0.08;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.restore();
    }
  });
}

function initChartTooltip() {
  const canvas = $("historyChart");
  const tooltip = $("chartTooltip");
  if (!canvas || !tooltip) return;

  function showAt(clientX) {
    if (!chartPointsCache.length) {
      tooltip.hidden = true;
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const relX = clientX - rect.left;
    let nearest = chartPointsCache[0];
    let bestDist = Math.abs(relX - nearest.x);
    for (let i = 1; i < chartPointsCache.length; i++) {
      const d = Math.abs(relX - chartPointsCache[i].x);
      if (d < bestDist) {
        bestDist = d;
        nearest = chartPointsCache[i];
      }
    }
    const { item } = nearest;
    tooltip.innerHTML =
      `<strong>${teluguTime(item.timestamp)}</strong><br>` +
      `pH: ${teluguNumber(item.ph)} | మసక: ${teluguNumber(item.turbidity)} | TDS: ${teluguNumber(item.tds)}`;
    tooltip.hidden = false;
    const tipX = Math.min(Math.max(nearest.x - 60, 6), rect.width - 175);
    tooltip.style.left = `${tipX}px`;
    tooltip.style.top = `8px`;
  }

  canvas.addEventListener("mousemove", (e) => showAt(e.clientX));
  canvas.addEventListener("mouseleave", () => {
    tooltip.hidden = true;
  });
  canvas.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches[0]) showAt(e.touches[0].clientX);
    },
    { passive: true }
  );
}

/* ---------------- Alerts & Voice ---------------- */
function renderAlerts(alerts) {
  const list = $("alertsList");
  list.innerHTML = "";
  if (!alerts || alerts.length === 0) {
    list.innerHTML = '<p class="empty">ఇంకా హెచ్చరికలు లేవు.</p>';
    return;
  }
  alerts.forEach((alert) => {
    const item = document.createElement("div");
    item.className = `alert-item ${alert.status}`;
    item.innerHTML = `<i></i><div><strong>${alert.heading}</strong><time>${teluguTime(alert.timestamp)}</time><p>${alert.message}</p></div>`;
    list.appendChild(item);
  });
}

function announce(text, critical = false) {
  lastAnnouncement = text;
  if (!voiceEnabled || muted) return;
  if (!("speechSynthesis" in window)) {
    $("listeningState").textContent = "ఈ బ్రౌజర్‌లో మాట వినిపించే సేవ అందుబాటులో లేదు.";
    return;
  }
  if (critical) window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  const voices = window.speechSynthesis.getVoices();
  const telugu = voices.find((voice) => voice.lang && voice.lang.toLowerCase().startsWith("te"));
  if (telugu) utterance.voice = telugu;
  utterance.lang = "te-IN";
  utterance.rate = 0.92;
  utterance.pitch = 1;
  window.speechSynthesis.speak(utterance);
}

function replayAnnouncement() {
  if (!lastAnnouncement) return;
  announce(lastAnnouncement);
}

/* ---------------- Dashboard Data Sync ---------------- */
async function fetchReadings() {
  try {
    const response = await fetch(`${apiBase}/readings`, { cache: "no-store" });
    if (!response.ok) throw new Error("Backend response failed");
    const data = await response.json();
    renderDashboard(data);
  } catch (error) {
    renderDashboard({
      connected: false,
      latest: null,
      timestamp: null,
      status: "connection",
      heading: "రీడింగ్ అందడం లేదు!",
      message: "ఫ్లాస్క్ బ్యాక్‌ఎండ్ అందుబాటులో లేదు. కనెక్షన్‌ను తనిఖీ చేయండి.",
      parameter_statuses: {},
      thresholds_configured: false,
      alerts: [],
      history: [],
      units: { turbidity: "సెన్సార్ చదువు", tds: "సెన్సార్ చదువు" },
    });
  }
}

function renderDashboard(data) {
  latestDataCache = data;
  const status = data.status || (data.connected ? "threshold_pending" : "connection");
  const statusCard = $("statusCard");
  statusCard.className = `status-card status-${status}`;
  $("statusHeading").textContent = data.heading || "రీడింగ్ కోసం వేచి ఉంది";
  $("statusMessage").textContent = data.message || "సెన్సార్ నుంచి సమాచారం కోసం ఎదురు చూస్తున్నాము.";
  $("statusIcon").textContent =
    status === "normal" || status === "recovery"
      ? "✓"
      : status === "warning"
      ? "!"
      : status === "critical"
      ? "⚠"
      : status === "cleaning"
      ? "⟳"
      : "●";

  $("stageLine").textContent = data.stage_label ? `ప్రస్తుత దశ: ${data.stage_label}` : "";

  // Update ESP32 Stage Pipeline Pills
  const stagePills = document.querySelectorAll("#stagePipeline .stage-pill");
  stagePills.forEach((pill) => {
    pill.classList.toggle("active", Boolean(data.connected && data.stage && pill.dataset.stage === data.stage));
  });

  // Update Central Environmental & Human Scene State
  const habitat = $("waterHabitat");
  if (habitat) {
    const isInspecting = habitat.classList.contains("inspecting");
    habitat.className = `habitat-panel state-${status}${isInspecting ? " inspecting" : ""}`;
  }
  const badge = $("habitatQualityBadge");
  if (badge) {
    const badgeLabels = {
      normal: "సెన్సార్ స్థితి: సాధారణం",
      recovery: "సెన్సార్ స్థితి: సాధారణానికి తిరిగి వచ్చింది",
      warning: "సెన్సార్ స్థితి: హెచ్చరిక",
      critical: "సెన్సార్ స్థితి: ప్రమాద హెచ్చరిక",
      cleaning: "సెన్సార్ స్థితి: పంపు శుభ్రత",
      threshold_pending: "సెన్సార్ స్థితి: పరిమితులు అవసరం",
      sensor_issue: "సెన్సార్ స్థితి: రీడింగ్ అసంపూర్ణం",
      connection: "సెన్సార్ స్థితి: కనెక్షన్ లేదు",
    };
    badge.textContent = badgeLabels[status] || "సెన్సార్ ఆధారిత నీటి స్థితి";
  }

  const connected = !!data.connected;
  $("connectionBadge").className = `connection ${connected ? "green" : "grey"}`;
  $("connectionText").textContent = connected ? "ESP32 కనెక్ట్ ఉంది" : "ESP32 కనెక్షన్ లేదు";
  $("lastUpdated").textContent = teluguTime(data.timestamp);

  const latest = data.latest;
  const states = data.parameter_statuses || {};
  const units = data.units || {};
  const thresholds = data.thresholds || {};

  setSensor("phCard", "phValue", "phState", "ph", latest?.ph, connected ? states.ph : "missing", thresholds);
  setSensor(
    "turbidityCard",
    "turbidityValue",
    "turbidityState",
    "turbidity",
    latest?.turbidity,
    connected ? states.turbidity : "missing",
    thresholds,
    units.turbidity
  );
  setSensor(
    "tdsCard",
    "tdsValue",
    "tdsState",
    "tds",
    latest?.tds,
    connected ? states.tds : "missing",
    thresholds,
    units.tds
  );

  // Sync Mini Hero Strip
  if ($("heroPh")) $("heroPh").textContent = teluguNumber(latest?.ph);
  if ($("heroTurbidity")) $("heroTurbidity").textContent = teluguNumber(latest?.turbidity);
  if ($("heroTds")) $("heroTds").textContent = teluguNumber(latest?.tds);

  renderAlerts(data.alerts);
  drawHistory(data.history || []);

  if (lastStatus !== status) {
    announce(`${data.heading} ${data.message}`, status === "critical");
    lastStatus = status;
  }
}

/* ---------------- Interactive Sample Inspection & Expandable Cards ---------------- */
function triggerSampleInspection() {
  const habitat = $("waterHabitat");
  const note = $("habitatNote");
  if (!habitat) return;
  habitat.classList.add("inspecting");
  if (note) {
    note.textContent = "సెన్సార్ నమూనా ప్రత్యక్షంగా పరిశీలించబడుతోంది...";
  }
  fetchReadings();
  setTimeout(() => {
    habitat.classList.remove("inspecting");
    if (note) {
      note.textContent = "pH, మసక స్థాయి మరియు TDS సెన్సార్ల ఆధారంగా ప్రత్యక్ష పర్యవేక్షణ. (తాగునీటి నిర్ధారణ కాదు)";
    }
  }, 2200);
}

function initInteractions() {
  const inspectBtn = $("inspectSampleBtn");
  const analystEl = $("humanAnalyst");
  if (inspectBtn) inspectBtn.addEventListener("click", triggerSampleInspection);
  if (analystEl) analystEl.addEventListener("click", triggerSampleInspection);

  document.querySelectorAll(".details-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = $(btn.dataset.target);
      if (!target) return;
      const expanded = btn.getAttribute("aria-expanded") === "true";
      btn.setAttribute("aria-expanded", expanded ? "false" : "true");
      btn.textContent = expanded ? "వివరాలు ▾" : "వివరాలు ▴";
      target.hidden = expanded;
    });
  });
}

/* ---------------- Chat & Settings ---------------- */
async function sendChat(text) {
  const question = text.trim();
  if (!question) return;
  bubble(question, "user");
  $("chatInput").value = "";
  try {
    const response = await fetch(`${apiBase}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: question }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "సమాధానం అందలేదు");
    bubble(data.answer, "bot");
    announce(data.answer);
  } catch (error) {
    bubble(error.message || "సమాధానం అందలేదు. దయచేసి ఆక్వాకల్చర్ నిపుణుడిని సంప్రదించండి.", "bot");
  }
}

async function loadSettings() {
  try {
    const response = await fetch(`${apiBase}/settings`, { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json();
    const thresholds = data.thresholds || {};
    const units = data.units || {};
    ["ph", "turbidity", "tds"].forEach((name) => {
      Object.entries(thresholds[name] || {}).forEach(([key, value]) => {
        const input = document.querySelector(`[name="${name}_${key}"]`);
        if (input) input.value = value ?? "";
      });
    });
    $("turbidityUnit").textContent = units.turbidity || "సెన్సార్ చదువు";
    $("tdsUnit").textContent = units.tds || "సెన్సార్ చదువు";
    const unitInput = document.querySelector('[name="turbidity_unit"]');
    if (unitInput) unitInput.value = units.turbidity || "";
    const tdsUnitInput = document.querySelector('[name="tds_unit"]');
    if (tdsUnitInput) tdsUnitInput.value = units.tds || "";
  } catch (error) {
    console.warn(error);
  }
}

async function saveSettings(event) {
  event.preventDefault();
  const form = new FormData($("settingsForm"));
  const thresholds = {};
  ["ph", "turbidity", "tds"].forEach((name) => {
    thresholds[name] = {};
    ["normal_min", "normal_max", "critical_min", "critical_max"].forEach((key) => {
      const raw = form.get(`${name}_${key}`);
      thresholds[name][key] = raw === null || raw === "" ? null : Number(raw);
    });
  });

  const newApiBase = $("backendUrl").value.trim().replace(/\/$/, "") || window.location.origin;
  apiBase = newApiBase;
  localStorage.setItem("aquaguard_api_base", apiBase);

  const units = {
    ph: "",
    turbidity: form.get("turbidity_unit")?.toString().trim() || "సెన్సార్ చదువు",
    tds: form.get("tds_unit")?.toString().trim() || "సెన్సార్ చదువు",
  };

  try {
    const response = await fetch(`${apiBase}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thresholds, units }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "అమరిక సేవ్ కాలేదు");
    $("settingsDialog").close();
    fetchReadings();
  } catch (error) {
    alert(error.message);
  }
}

$("enableVoice").addEventListener("click", () => {
  voiceEnabled = true;
  muted = false;
  $("muteVoice").textContent = "🔇 మ్యూట్";
  $("enableVoice").textContent = "🔊 వాయిస్ ప్రారంభమైంది";
  $("listeningState").textContent = "తెలుగు వాయిస్ సిద్ధంగా ఉంది.";
  if (!("speechSynthesis" in window)) {
    $("listeningState").textContent = "ఈ బ్రౌజర్‌లో తెలుగు వాయిస్ అవుట్పుట్ అందుబాటులో లేదు.";
  } else {
    window.speechSynthesis.getVoices();
    announce("ఆక్వాగార్డ్ వాయిస్ సహాయం ప్రారంభమైంది.");
  }
});

$("muteVoice").addEventListener("click", () => {
  muted = !muted;
  $("muteVoice").textContent = muted ? "🔊 మ్యూట్ తీసివేయి" : "🔇 మ్యూట్";
  if (muted && "speechSynthesis" in window) window.speechSynthesis.cancel();
});
$("replayVoice").addEventListener("click", replayAnnouncement);

$("sendChat").addEventListener("click", () => sendChat($("chatInput").value));
$("chatInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter") sendChat($("chatInput").value);
});
$("clearChat").addEventListener("click", () => {
  $("chatMessages").innerHTML = "";
  bubble("నమస్కారం! నేను ఆక్వాగార్డ్ సహాయకుడిని. మీ చెరువులో నీటి పరిస్థితుల గురించి ఏమైనా సందేహాలు ఉంటే తెలుగులో అడగండి.", "bot");
});

$("micButton").addEventListener("click", () => {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    $("listeningState").textContent = "ఈ బ్రౌజర్‌లో తెలుగులో మాట్లాడే గుర్తింపు అందుబాటులో లేదు. వచన పెట్టెను ఉపయోగించండి.";
    return;
  }
  recognition = recognition || new SpeechRecognition();
  recognition.lang = "te-IN";
  recognition.interimResults = true;
  recognition.continuous = false;
  $("listeningState").textContent = "వింటున్నాను...";
  $("micButton").classList.add("listening");
  recognition.onresult = (event) => {
    let transcript = "";
    for (let i = event.resultIndex; i < event.results.length; i++) transcript += event.results[i][0].transcript;
    $("chatInput").value = transcript;
  };
  recognition.onend = () => {
    $("micButton").classList.remove("listening");
    $("listeningState").textContent = "";
    if ($("chatInput").value.trim()) sendChat($("chatInput").value);
  };
  recognition.onerror = (event) => {
    $("micButton").classList.remove("listening");
    $("listeningState").textContent =
      event.error === "not-allowed" ? "మైక్రోఫోన్ అనుమతి ఇవ్వండి." : "మాట గుర్తించడం సాధ్యపడలేదు. వచనం టైప్ చేయండి.";
  };
  recognition.start();
});

$("settingsButton").addEventListener("click", () => {
  $("backendUrl").value = apiBase;
  loadSettings();
  $("settingsDialog").showModal();
});
$("closeSettings").addEventListener("click", () => $("settingsDialog").close());
$("cancelSettings").addEventListener("click", () => $("settingsDialog").close());
$("settingsForm").addEventListener("submit", saveSettings);
window.addEventListener("resize", () => {
  if (latestDataCache) drawHistory(latestDataCache.history || []);
});

initThemeToggle();
initInteractions();
initChartTooltip();
bubble(
  "నమస్కారం! నేను ఆక్వాగార్డ్ సహాయకుడిని. మీ చెరువులో నీటి పరిస్థితుల గురించి ఏమైనా సందేహాలు ఉంటే తెలుగులో అడగండి. నేను మీకు సహాయం చేస్తాను.",
  "bot"
);
fetchReadings();
setInterval(fetchReadings, 2000);
