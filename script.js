const STORAGE_KEY = "shms_health_logs_v1";
let port, writer, reader;
let cachedLogs = [];

const connectBtn = document.getElementById("connectBtn");
const startBtn = document.getElementById("startBtn");
const connBadge = document.getElementById("connBadge");
const stageTitle = document.getElementById("stageTitle");
const stageDesc = document.getElementById("stageDesc");
const timerText = document.getElementById("timerText");
const progressFill = document.getElementById("progressFill");

const pillPulse = document.getElementById("pillPulse");
const pillSwitch = document.getElementById("pillSwitch");
const pillTemp = document.getElementById("pillTemp");
const cardPulse = document.getElementById("cardPulse");
const cardBody = document.getElementById("cardBody");

const valBpm = document.getElementById("valBpm");
const valBody = document.getElementById("valBody");
const valRoom = document.getElementById("valRoom");
const valHum = document.getElementById("valHum");
const liveRoom = document.getElementById("liveRoom");
const liveHum = document.getElementById("liveHum");
const logBody = document.getElementById("logBody");

const svgIdle = document.getElementById("svgIdle");
const svgPulse = document.getElementById("svgPulse");
const svgSwitch = document.getElementById("svgSwitch");
const svgTemp = document.getElementById("svgTemp");
const svgDone = document.getElementById("svgDone");
const thermMercury = document.getElementById("thermMercury");

function setStageVisuals(mode) {
  [svgIdle, svgPulse, svgSwitch, svgTemp, svgDone].forEach(el => el.classList.add("hidden"));
  [pillPulse, pillSwitch, pillTemp].forEach(p => p.classList.remove("active", "done"));
  cardPulse.classList.remove("scanning-pulse");
  cardBody.classList.remove("scanning-temp");

  if (mode === "IDLE") {
    svgIdle.classList.remove("hidden");
  } else if (mode === "PULSE") {
    svgPulse.classList.remove("hidden");
    pillPulse.classList.add("active");
    cardPulse.classList.add("scanning-pulse");
  } else if (mode === "SWITCH") {
    svgSwitch.classList.remove("hidden");
    pillPulse.classList.add("done");
    pillSwitch.classList.add("active");
  } else if (mode === "TEMP") {
    svgTemp.classList.remove("hidden");
    pillPulse.classList.add("done");
    pillSwitch.classList.add("done");
    pillTemp.classList.add("active");
    cardBody.classList.add("scanning-temp");
  } else if (mode === "DONE") {
    svgDone.classList.remove("hidden");
    [pillPulse, pillSwitch, pillTemp].forEach(p => p.classList.add("done"));
  }
}

function updateThermometerVisual(tempC) {
  const pct = Math.max(0, Math.min(1, (tempC - 20) / 20));
  const height = 6 + pct * 26;
  const y = 46 - height;
  thermMercury.setAttribute("y", y.toFixed(1));
  thermMercury.setAttribute("height", height.toFixed(1));
}

async function initLogs() {
  try {
    const res = await fetch("/api/logs");
    if (res.ok) {
      cachedLogs = await res.json();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cachedLogs));
      renderLogs();
      return;
    }
  } catch (e) {
    // Fallback to localStorage if opened without server.py
  }
  cachedLogs = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
  renderLogs();
}

async function persistLogs(logs) {
  cachedLogs = logs;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(logs));
  renderLogs();
  try {
    await fetch("/api/logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(logs)
    });
  } catch (e) {
    console.warn("Server sync skipped (using localStorage).");
  }
}

function renderLogs() {
  if (!cachedLogs.length) {
    logBody.innerHTML = '<tr><td colspan="5" class="empty">No scans recorded yet.</td></tr>';
    return;
  }
  logBody.innerHTML = cachedLogs.map(l => `
    <tr>
      <td>${l.time}</td>
      <td>${l.bpm} BPM</td>
      <td>${l.bodyTemp} °C</td>
      <td>${l.roomTemp} °C</td>
      <td>${l.humidity}%</td>
    </tr>
  `).join("");
}

connectBtn.addEventListener("click", async () => {
  if (!("serial" in navigator)) {
    alert("Web Serial API requires Google Chrome or Microsoft Edge.");
    return;
  }
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 9600 });

    const textEncoder = new TextEncoderStream();
    textEncoder.readable.pipeTo(port.writable);
    writer = textEncoder.writable.getWriter();

    connBadge.textContent = "Connected";
    connBadge.classList.add("connected");
    connectBtn.disabled = true;
    startBtn.disabled = false;
    setStageVisuals("IDLE");
    stageTitle.textContent = "Ready to Scan";
    stageDesc.textContent = "Place your finger lightly on the Pulse Sensor, then click Start 34s Guided Scan.";
    readLoop();
  } catch (err) {
    console.error(err);
    alert("Could not connect. Make sure Arduino IDE Serial Monitor is CLOSED.");
  }
});

startBtn.addEventListener("click", async () => {
  if (!writer) return;
  startBtn.disabled = true;
  valBpm.textContent = "--";
  valBody.textContent = "--";
  progressFill.style.width = "0%";
  setStageVisuals("PULSE");
  await writer.write("START\n");
});

async function readLoop() {
  const textDecoder = new TextDecoderStream();
  port.readable.pipeTo(textDecoder.writable);
  reader = textDecoder.readable.getReader();

  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      handleMessage(line.trim());
    }
  }
}

function handleMessage(raw) {
  if (!raw.startsWith("{")) return;
  try {
    const data = JSON.parse(raw);

    if (data.stage === "ENV") {
      valRoom.textContent = data.roomTemp.toFixed(1);
      valHum.textContent = data.humidity;
      liveRoom.classList.add("active");
      liveHum.classList.add("active");
    } else if (data.stage === "PULSE") {
      setStageVisuals("PULSE");
      const pct = ((15 - data.sec) / 34) * 100;
      stageTitle.textContent = "Step 1/2: Measuring Pulse";
      stageDesc.textContent = "Keep your fingertip lightly on the Pulse Sensor...";
      timerText.textContent = `${data.sec}s`;
      progressFill.style.width = `${Math.max(5, pct)}%`;
      valBpm.textContent = data.bpm;
    } else if (data.stage === "PROMPT_TEMP") {
      setStageVisuals("SWITCH");
      const pct = ((15 + (4 - data.sec)) / 34) * 100;
      stageTitle.textContent = "Switch Sensor Now!";
      stageDesc.textContent = "Touch and hold the LM35 temperature sensor between your fingers.";
      timerText.textContent = `${data.sec}s`;
      progressFill.style.width = `${pct}%`;
    } else if (data.stage === "TEMP") {
      setStageVisuals("TEMP");
      const pct = ((19 + (15 - data.sec)) / 34) * 100;
      stageTitle.textContent = "Step 2/2: Measuring Body Temperature";
      stageDesc.textContent = "Hold the LM35 steadily while it stabilizes...";
      timerText.textContent = `${data.sec}s`;
      progressFill.style.width = `${pct}%`;
      valBody.textContent = data.bodyTemp.toFixed(1);
      updateThermometerVisual(data.bodyTemp);
    } else if (data.stage === "DONE") {
      setStageVisuals("DONE");
      stageTitle.textContent = "Scan Complete";
      stageDesc.textContent = "Results synced with OLED and saved to logs.json.";
      timerText.textContent = "Done";
      progressFill.style.width = "100%";

      valBpm.textContent = data.bpm;
      valBody.textContent = data.bodyTemp.toFixed(1);
      valRoom.textContent = data.roomTemp.toFixed(1);
      valHum.textContent = data.humidity;

      const updated = [
        {
          time: new Date().toLocaleString(),
          bpm: data.bpm,
          bodyTemp: data.bodyTemp.toFixed(1),
          roomTemp: data.roomTemp.toFixed(1),
          humidity: data.humidity
        },
        ...cachedLogs
      ];
      persistLogs(updated);
      startBtn.disabled = false;
    }
  } catch (e) {
    console.warn("Parse error:", raw);
  }
}

document.getElementById("exportBtn").addEventListener("click", () => {
  if (!cachedLogs.length) return alert("No logs to export.");
  const csv = [
    "Date & Time,BPM,Body Temp (C),Room Temp (C),Humidity (%)",
    ...cachedLogs.map(l => `"${l.time}",${l.bpm},${l.bodyTemp},${l.roomTemp},${l.humidity}`)
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "health_monitor_log.csv";
  a.click();
});

document.getElementById("clearBtn").addEventListener("click", () => {
  if (confirm("Clear all saved health logs?")) {
    persistLogs([]);
  }
});

initLogs();