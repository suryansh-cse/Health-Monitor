(() => {
  "use strict";

  // ==================== Config ====================
  const BAUD_RATE = 9600;
  const HOLD_MS = 1200; // Keep matched with --hold-ms in style.css
  const STORAGE_KEY = "shms_scan_logs_v1";

  const STAGE_DURATION = {
    PULSE: 15,
    PROMPT_TEMP: 4,
    TEMP: 15,
  };
  const TOTAL_SCAN_SEC =
    STAGE_DURATION.PULSE + STAGE_DURATION.PROMPT_TEMP + STAGE_DURATION.TEMP;

  // ==================== DOM References ====================
  const el = {
    connBadge: document.getElementById("connBadge"),
    connectBtn: document.getElementById("connectBtn"),
    startBtn: document.getElementById("startBtn"),

    virtualBtn: document.getElementById("virtualBtn"),
    virtualBtnTitle: document.getElementById("virtualBtnTitle"),
    virtualBtnHint: document.getElementById("virtualBtnHint"),
    virtualBtnStatus: document.getElementById("virtualBtnStatus"),
    quickCmds: document.querySelectorAll(".quick-cmd[data-cmd]"),

    statusPanel: document.getElementById("statusPanel"),
    svgs: {
      idle: document.getElementById("svgIdle"),
      pulse: document.getElementById("svgPulse"),
      switch: document.getElementById("svgSwitch"),
      temp: document.getElementById("svgTemp"),
      done: document.getElementById("svgDone"),
    },
    thermMercury: document.getElementById("thermMercury"),

    stageTitle: document.getElementById("stageTitle"),
    timerText: document.getElementById("timerText"),
    stageDesc: document.getElementById("stageDesc"),

    pillPulse: document.getElementById("pillPulse"),
    pillSwitch: document.getElementById("pillSwitch"),
    pillTemp: document.getElementById("pillTemp"),
    progressFill: document.getElementById("progressFill"),

    cardPulse: document.getElementById("cardPulse"),
    cardBody: document.getElementById("cardBody"),
    valBpm: document.getElementById("valBpm"),
    valBody: document.getElementById("valBody"),
    valRoom: document.getElementById("valRoom"),
    valHum: document.getElementById("valHum"),
    liveRoom: document.getElementById("liveRoom"),
    liveHum: document.getElementById("liveHum"),

    exportBtn: document.getElementById("exportBtn"),
    clearBtn: document.getElementById("clearBtn"),
    logBody: document.getElementById("logBody"),
  };

  // ==================== App State ====================
  let port = null;
  let reader = null;
  let readLoopPromise = null;
  let isConnected = false;
  let isDisconnecting = false;
  let writeChain = Promise.resolve();

  let currentView = "ENV"; // Matches starting on ROOM ENV • 2/2
  let currentStage = "IDLE";
  let isScanning = false;
  let sosActive = false;
  let scanSaved = false;

  let localTimer = null;
  let stageRemainingSec = 0;

  let latestReadings = {
    bpm: null,
    bodyTemp: null,
    roomTemp: null,
    humidity: null,
  };

  let scanLogs = [];

  // Virtual button gesture state
  let holdTimer = null;
  let pointerIsDown = false;
  let keyIsDown = false;
  let holdTriggered = false;

  // ==================== Helpers ====================
  function isPresent(val) {
    return val !== undefined && val !== null && val !== "" && !Number.isNaN(Number(val));
  }

  function formatNumber(val, decimals = 0) {
    if (!isPresent(val)) return "--";
    const num = Number(val);
    return decimals > 0 ? num.toFixed(decimals) : String(Math.round(num));
  }

  function setButtonStatus(msg) {
    if (el.virtualBtnStatus) {
      el.virtualBtnStatus.textContent = msg;
    }
  }

  function showSvg(activeKey) {
    Object.entries(el.svgs).forEach(([key, node]) => {
      if (!node) return;
      node.classList.toggle("hidden", key !== activeKey);
    });
  }

  function setPillStates(activeStage) {
    const pills = [el.pillPulse, el.pillSwitch, el.pillTemp];
    pills.forEach((p) => {
      if (!p) return;
      p.classList.remove("active", "done");
    });

    if (activeStage === "PULSE") {
      el.pillPulse?.classList.add("active");
    } else if (activeStage === "PROMPT_TEMP") {
      el.pillPulse?.classList.add("done");
      el.pillSwitch?.classList.add("active");
    } else if (activeStage === "TEMP") {
      el.pillPulse?.classList.add("done");
      el.pillSwitch?.classList.add("done");
      el.pillTemp?.classList.add("active");
    } else if (activeStage === "DONE") {
      pills.forEach((p) => p?.classList.add("done"));
    }
  }

  function setCardHighlights(activeStage) {
    el.cardPulse?.classList.toggle("active", activeStage === "PULSE");
    el.cardBody?.classList.toggle("active", activeStage === "TEMP");
  }

  function setProgress(pct) {
    if (!el.progressFill) return;
    const clamped = Math.max(0, Math.min(100, pct));
    el.progressFill.style.width = `${clamped}%`;
  }

  function setThermometer(ratio) {
    if (!el.thermMercury) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    // Fits SVG tube bottom y=50, rising toward y=14
    const height = Math.round(10 + clamped * 26);
    const y = 50 - height;
    el.thermMercury.setAttribute("height", String(height));
    el.thermMercury.setAttribute("y", String(y));
  }

  function pulseLivePills() {
    [el.liveRoom, el.liveHum].forEach((pill) => {
      if (!pill) return;
      pill.classList.remove("flash");
      void pill.offsetWidth;
      pill.classList.add("flash");
    });
  }

  function stopLocalTimer() {
    if (localTimer) {
      clearInterval(localTimer);
      localTimer = null;
    }
  }

  function startStageCountdown(stage, durationSec, customStartRemaining) {
    stopLocalTimer();
    stageRemainingSec = isPresent(customStartRemaining)
      ? Math.max(0, Number(customStartRemaining))
      : durationSec;

    const renderTick = () => {
      if (el.timerText) {
        el.timerText.textContent = `${Math.ceil(stageRemainingSec)}s`;
      }

      let elapsed = 0;
      if (stage === "PULSE") {
        elapsed = STAGE_DURATION.PULSE - stageRemainingSec;
      } else if (stage === "PROMPT_TEMP") {
        elapsed = STAGE_DURATION.PULSE + (STAGE_DURATION.PROMPT_TEMP - stageRemainingSec);
      } else if (stage === "TEMP") {
        elapsed =
          STAGE_DURATION.PULSE +
          STAGE_DURATION.PROMPT_TEMP +
          (STAGE_DURATION.TEMP - stageRemainingSec);

        // Animate mercury with live temp if available, else follow countdown progress
        if (isPresent(latestReadings.bodyTemp)) {
          const tempRatio = (Number(latestReadings.bodyTemp) - 30) / 12;
          setThermometer(tempRatio);
        } else {
          setThermometer((STAGE_DURATION.TEMP - stageRemainingSec) / STAGE_DURATION.TEMP);
        }
      }

      setProgress((elapsed / TOTAL_SCAN_SEC) * 100);
    };

    renderTick();

    localTimer = setInterval(() => {
      if (stageRemainingSec <= 0) {
        stopLocalTimer();
        return;
      }
      stageRemainingSec = Math.max(0, stageRemainingSec - 1);
      renderTick();
    }, 1000);
  }

  function updateConnectionUI(connected) {
    isConnected = connected;

    if (el.connBadge) {
      el.connBadge.textContent = connected
        ? sosActive
          ? "SOS Active"
          : "Connected"
        : "Disconnected";
      el.connBadge.classList.toggle("connected", connected && !sosActive);
      el.connBadge.classList.toggle("sos-active", sosActive);
    }

    if (el.connectBtn) {
      el.connectBtn.textContent = connected
        ? "Disconnect Arduino"
        : "1. Connect Arduino (USB)";
    }

    if (el.startBtn) {
      el.startBtn.disabled = !connected || isScanning;
    }
  }

  function updateVirtualButtonUI() {
    if (!el.virtualBtn || !el.virtualBtnTitle || !el.virtualBtnHint) return;

    el.virtualBtn.classList.toggle("sos-active", sosActive);
    el.statusPanel?.classList.toggle("sos-active", sosActive);

    if (sosActive) {
      el.virtualBtnTitle.textContent = "SOS Active — Tap: Switch View";
      el.virtualBtnHint.textContent = "Hold 1.2s or hit Clear / Mute to silence";
    } else {
      const nextLabel = currentView === "VIT" ? "Room Env (ENV)" : "Vitals (VIT)";
      el.virtualBtnTitle.textContent = `Tap: Switch to ${nextLabel}`;
      el.virtualBtnHint.textContent = "Hold 1.2s: Trigger SOS";
    }
  }

  function setSosState(active) {
    sosActive = Boolean(active);
    updateVirtualButtonUI();
    updateConnectionUI(isConnected);

    if (sosActive) {
      stopLocalTimer();
      isScanning = false;
      currentStage = "SOS";
      showSvg("idle");
      setCardHighlights("SOS");
      if (el.stageTitle) el.stageTitle.textContent = "SOS ALERT ACTIVE";
      if (el.timerText) el.timerText.textContent = "ALERT";
      if (el.stageDesc) {
        el.stageDesc.textContent =
          "Emergency alert triggered. Press Clear / Mute or hold Virtual D3 to silence.";
      }
      if (el.startBtn) el.startBtn.disabled = !isConnected;
    } else if (currentStage === "SOS") {
      applyStage("IDLE");
    }
  }

  function applyMetrics(data) {
    const bpm = data.bpm ?? data.BPM ?? data.pulse;
    const bodyTemp = data.bodyTemp ?? data.body ?? data.temp;
    const roomTemp = data.roomTemp ?? data.room;
    const humidity = data.humidity ?? data.hum;

    if (isPresent(bpm)) {
      latestReadings.bpm = Number(bpm);
      if (el.valBpm) el.valBpm.textContent = formatNumber(bpm, 0);
    }

    if (isPresent(bodyTemp)) {
      latestReadings.bodyTemp = Number(bodyTemp);
      if (el.valBody) el.valBody.textContent = formatNumber(bodyTemp, 1);
      setThermometer((Number(bodyTemp) - 30) / 12);
    }

    let envUpdated = false;
    if (isPresent(roomTemp)) {
      latestReadings.roomTemp = Number(roomTemp);
      if (el.valRoom) el.valRoom.textContent = formatNumber(roomTemp, 1);
      envUpdated = true;
    }

    if (isPresent(humidity)) {
      latestReadings.humidity = Number(humidity);
      if (el.valHum) el.valHum.textContent = formatNumber(humidity, 0);
      envUpdated = true;
    }

    if (envUpdated) pulseLivePills();
  }

  function applyStage(stageName, data = {}) {
    const stage = String(stageName || "IDLE").toUpperCase();
    const remaining = data.remaining ?? data.sec ?? data.seconds;

    if (stage === "ENV") {
      currentView = "ENV";
      updateVirtualButtonUI();
      if (!isScanning && !sosActive) {
        currentStage = "ENV";
        if (el.stageTitle) el.stageTitle.textContent = "Room Environment Mode";
        if (el.timerText) el.timerText.textContent = "LIVE";
        if (el.stageDesc) {
          el.stageDesc.textContent =
            data.msg || "Showing live DHT11 temperature & humidity. Tap Virtual D3 for Vitals.";
        }
        showSvg("idle");
        setCardHighlights("ENV");
      }
      return;
    }

    if (stage === "VIT") {
      currentView = "VIT";
      updateVirtualButtonUI();
      if (!isScanning && !sosActive) {
        currentStage = "VIT";
        if (el.stageTitle) el.stageTitle.textContent = "Vitals View Active";
        if (el.timerText) el.timerText.textContent = "READY";
        if (el.stageDesc) {
          el.stageDesc.textContent =
            data.msg || "OLED switched to Vitals. Click Start 34s Guided Scan to measure.";
        }
        showSvg("idle");
        setCardHighlights("VIT");
      }
      return;
    }

    if (stage === "SOS") {
      setSosState(true);
      return;
    }

    if (stage === "CLEAR") {
      setSosState(false);
      return;
    }

    if (stage === "IDLE" || stage === "READY") {
      stopLocalTimer();
      isScanning = false;
      currentStage = "IDLE";
      setPillStates("IDLE");
      setCardHighlights("IDLE");
      setProgress(0);
      setThermometer(0.2);
      showSvg("idle");

      if (el.stageTitle) {
        el.stageTitle.textContent = isConnected
          ? "Ready to scan"
          : "Waiting to connect...";
      }
      if (el.timerText) el.timerText.textContent = isConnected ? "READY" : "--";
      if (el.stageDesc) {
        el.stageDesc.textContent = isConnected
          ? "Use Start 34s Guided Scan or tap/hold Virtual D3 to control the OLED and SOS."
          : "Connect your Arduino UNO via USB, then click Start 34s Guided Scan.";
      }
      if (el.startBtn) el.startBtn.disabled = !isConnected;
      return;
    }

    if (stage === "PULSE") {
      if (currentStage !== "PULSE") {
        scanSaved = false;
        latestReadings.bpm = null;
        latestReadings.bodyTemp = null;
        if (el.valBpm) el.valBpm.textContent = "--";
        if (el.valBody) el.valBody.textContent = "--";
      }
      isScanning = true;
      currentStage = "PULSE";
      currentView = "VIT";
      updateVirtualButtonUI();
      showSvg("pulse");
      setPillStates("PULSE");
      setCardHighlights("PULSE");
      if (el.stageTitle) el.stageTitle.textContent = "Step 1: Measuring Heart Rate";
      if (el.stageDesc) {
        el.stageDesc.textContent =
          data.msg || "Place your finger lightly and steadily on the pulse sensor.";
      }
      if (el.startBtn) el.startBtn.disabled = true;

      if (isPresent(remaining)) {
        startStageCountdown("PULSE", STAGE_DURATION.PULSE, Number(remaining));
      } else if (!localTimer || el.timerText?.textContent === "READY") {
        startStageCountdown("PULSE", STAGE_DURATION.PULSE);
      }
      return;
    }

    if (stage === "PROMPT_TEMP" || stage === "SWITCH") {
      isScanning = true;
      const isNew = currentStage !== "PROMPT_TEMP";
      currentStage = "PROMPT_TEMP";
      showSvg("switch");
      setPillStates("PROMPT_TEMP");
      setCardHighlights("PROMPT_TEMP");
      if (el.stageTitle) el.stageTitle.textContent = "Step 2: Switch to Body Temp Sensor";
      if (el.stageDesc) {
        el.stageDesc.textContent =
          data.msg || "Lift your finger off the pulse sensor and hold the LM35 temperature sensor.";
      }
      if (el.startBtn) el.startBtn.disabled = true;

      if (isPresent(remaining)) {
        startStageCountdown("PROMPT_TEMP", STAGE_DURATION.PROMPT_TEMP, Number(remaining));
      } else if (isNew) {
        startStageCountdown("PROMPT_TEMP", STAGE_DURATION.PROMPT_TEMP);
      }
      return;
    }

    if (stage === "TEMP") {
      isScanning = true;
      const isNew = currentStage !== "TEMP";
      currentStage = "TEMP";
      showSvg("temp");
      setPillStates("TEMP");
      setCardHighlights("TEMP");
      if (el.stageTitle) el.stageTitle.textContent = "Step 3: Measuring Body Temperature";
      if (el.stageDesc) {
        el.stageDesc.textContent =
          data.msg || "Hold steady on the LM35 sensor while the reading stabilizes.";
      }
      if (el.startBtn) el.startBtn.disabled = true;

      if (isPresent(remaining)) {
        startStageCountdown("TEMP", STAGE_DURATION.TEMP, Number(remaining));
      } else if (isNew) {
        startStageCountdown("TEMP", STAGE_DURATION.TEMP);
      }
      return;
    }

    if (stage === "DONE") {
      stopLocalTimer();
      isScanning = false;
      currentStage = "DONE";
      showSvg("done");
      setPillStates("DONE");
      setCardHighlights("DONE");
      setProgress(100);
      if (el.stageTitle) el.stageTitle.textContent = "Scan Complete";
      if (el.timerText) el.timerText.textContent = "DONE";
      if (el.stageDesc) {
        el.stageDesc.textContent = data.msg || "Results recorded to Scan History.";
      }
      if (el.startBtn) el.startBtn.disabled = !isConnected;

      if (!scanSaved) {
        scanSaved = true;
        saveScanLog({
          time: new Date().toLocaleString(),
          bpm: latestReadings.bpm,
          bodyTemp: latestReadings.bodyTemp,
          roomTemp: latestReadings.roomTemp,
          humidity: latestReadings.humidity,
        });
      }
    }
  }

  // ==================== Serial Line Parser ====================
  function handleSerialLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;

    // 1. JSON payload from SHMS.ino
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const data = JSON.parse(line);
        applyMetrics(data);

        if (data.sos === true) {
          setSosState(true);
        } else if (data.sos === false && sosActive) {
          setSosState(false);
        }

        const rawStage = data.stage || data.phase || data.state || data.event || data.type;
        if (rawStage) {
          applyStage(rawStage, data);
        }

        if (isPresent(data.progress)) {
          setProgress(Number(data.progress));
        }
        return;
      } catch (err) {
        console.warn("Skipped malformed serial JSON:", line, err);
        return;
      }
    }

    // 2. Plain-text ACKs and status keywords
    const upper = line.toUpperCase();

    if (upper.startsWith("ACK:")) {
      const cmd = upper.slice(4).trim();
      setButtonStatus(`Arduino confirmed: ${cmd}`);
      if (cmd === "VIT" || cmd === "ENV") {
        currentView = cmd;
        applyStage(cmd);
      } else if (cmd === "SOS") {
        setSosState(true);
      } else if (cmd === "CLEAR") {
        setSosState(false);
      }
      return;
    }

    if (upper.startsWith("STAGE:")) {
      applyStage(upper.slice(6).trim());
      return;
    }

    if (upper === "SOS" || upper === "SOS_ACTIVE") {
      setSosState(true);
      setButtonStatus("SOS alert active on Arduino.");
      return;
    }

    if (upper === "CLEAR" || upper === "SOS_CLEAR") {
      setSosState(false);
      setButtonStatus("SOS cleared / muted.");
    }
  }

  // ==================== Web Serial Connection ====================
  async function connectSerial() {
    if (!("serial" in navigator)) {
      alert("Web Serial API requires Chrome or Edge over localhost or HTTPS.");
      setButtonStatus("Web Serial not supported in this browser.");
      return;
    }

    try {
      port = await navigator.serial.requestPort();
      await port.open({ baudRate: BAUD_RATE });

      isDisconnecting = false;
      updateConnectionUI(true);
      applyStage("IDLE");
      setButtonStatus(`Connected at ${BAUD_RATE} baud. Virtual D3 ready.`);

      startReadLoop();
    } catch (err) {
      if (err?.name !== "NotFoundError") {
        console.error("Serial connect error:", err);
        setButtonStatus(`Connection failed: ${err.message}`);
      }
      port = null;
      updateConnectionUI(false);
    }
  }

  async function startReadLoop() {
    if (!port?.readable) return;

    const decoder = new TextDecoder();
    let buffer = "";

    readLoopPromise = (async () => {
      while (port?.readable && !isDisconnecting) {
        reader = port.readable.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || "";

            for (const line of lines) {
              handleSerialLine(line);
            }
          }
        } catch (err) {
          if (!isDisconnecting) {
            console.error("Serial read error:", err);
            setButtonStatus(`Serial read error: ${err.message}`);
          }
        } finally {
          reader.releaseLock();
          reader = null;
        }
      }
    })();

    await readLoopPromise;
  }

  async function disconnectSerial() {
    isDisconnecting = true;
    stopLocalTimer();

    try {
      if (reader) {
        await reader.cancel();
      }
      if (readLoopPromise) {
        await readLoopPromise;
      }
      if (port) {
        await port.close();
      }
    } catch (err) {
      console.warn("Error while disconnecting:", err);
    } finally {
      port = null;
      reader = null;
      readLoopPromise = null;
      isScanning = false;
      sosActive = false;
      updateVirtualButtonUI();
      updateConnectionUI(false);
      applyStage("IDLE");
      setButtonStatus("Disconnected — reconnect USB to send commands.");
      isDisconnecting = false;
    }
  }

  function sendCommand(rawCmd) {
    const cmd = String(rawCmd || "").trim().toUpperCase();
    if (!cmd) return Promise.resolve(false);

    if (!isConnected || !port?.writable) {
      setButtonStatus(`Not connected — click "1. Connect Arduino (USB)" before sending ${cmd}.`);
      return Promise.resolve(false);
    }

    const encoded = new TextEncoder().encode(`${cmd}\n`);

    const run = async () => {
      const writer = port.writable.getWriter();
      try {
        await writer.write(encoded);
        setButtonStatus(`Sent: ${cmd}`);

        if (cmd === "VIT" || cmd === "ENV") {
          currentView = cmd;
          updateVirtualButtonUI();
        } else if (cmd === "SOS") {
          setSosState(true);
        } else if (cmd === "CLEAR") {
          setSosState(false);
        } else if (cmd === "START") {
          scanSaved = false;
          applyStage("PULSE");
        }
        return true;
      } catch (err) {
        console.error(`Failed to send ${cmd}:`, err);
        setButtonStatus(`Could not send ${cmd}: ${err.message}`);
        return false;
      } finally {
        writer.releaseLock();
      }
    };

    writeChain = writeChain.then(run, run);
    return writeChain;
  }

  // Expose helpers for quick DevTools testing
  window.sendCommand = sendCommand;
  window.setVirtualSosState = setSosState;

  // ==================== Virtual D3 Button ====================
  function cancelHold() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    pointerIsDown = false;
    keyIsDown = false;
    el.virtualBtn?.classList.remove("holding");
  }

  function beginHold() {
    holdTriggered = false;
    el.virtualBtn?.classList.add("holding");

    holdTimer = setTimeout(() => {
      holdTriggered = true;
      el.virtualBtn?.classList.remove("holding");
      const cmd = sosActive ? "CLEAR" : "SOS";
      sendCommand(cmd);
    }, HOLD_MS);
  }

  function finishPress() {
    const wasHold = holdTriggered;
    cancelHold();

    if (!wasHold) {
      const nextCmd = currentView === "VIT" ? "ENV" : "VIT";
      sendCommand(nextCmd);
    }
  }

  if (el.virtualBtn) {
    el.virtualBtn.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      pointerIsDown = true;
      beginHold();
    });

    el.virtualBtn.addEventListener("pointerup", () => {
      if (!pointerIsDown) return;
      finishPress();
    });

    el.virtualBtn.addEventListener("pointercancel", cancelHold);
    el.virtualBtn.addEventListener("pointerleave", cancelHold);
    el.virtualBtn.addEventListener("contextmenu", (e) => e.preventDefault());

    el.virtualBtn.addEventListener("keydown", (e) => {
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      if (e.repeat || keyIsDown) return;
      keyIsDown = true;
      beginHold();
    });

    el.virtualBtn.addEventListener("keyup", (e) => {
      if (e.key !== " " && e.key !== "Enter") return;
      if (!keyIsDown) return;
      e.preventDefault();
      finishPress();
    });

    window.addEventListener("blur", cancelHold);
  }

  el.quickCmds.forEach((btn) => {
    btn.addEventListener("click", () => {
      const cmd = btn.dataset.cmd;
      sendCommand(cmd);
    });
  });

  // ==================== Scan History & /api/logs ====================
  function normalizeLogEntry(raw) {
    if (!raw || typeof raw !== "object") return null;
    return {
      time: raw.time ?? raw.timestamp ?? new Date().toLocaleString(),
      bpm: raw.bpm ?? raw.BPM ?? raw.pulse ?? null,
      bodyTemp: raw.bodyTemp ?? raw.body ?? raw.temp ?? null,
      roomTemp: raw.roomTemp ?? raw.room ?? null,
      humidity: raw.humidity ?? raw.hum ?? null,
    };
  }

  function cacheLogsLocal() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(scanLogs));
    } catch {
      // Ignore storage quota issues
    }
  }

  function renderLogs() {
    if (!el.logBody) return;
    el.logBody.textContent = "";

    if (!scanLogs.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.textContent = "No scans recorded yet.";
      td.style.textAlign = "center";
      td.style.opacity = "0.7";
      tr.appendChild(td);
      el.logBody.appendChild(tr);
      return;
    }

    const ordered = [...scanLogs];
    if (ordered.length > 1) {
      const first = Date.parse(ordered[0].time);
      const last = Date.parse(ordered[ordered.length - 1].time);
      if (!Number.isNaN(first) && !Number.isNaN(last) && first < last) {
        ordered.reverse();
      }
    }

    for (const entry of ordered) {
      const tr = document.createElement("tr");

      const cells = [
        entry.time,
        isPresent(entry.bpm) ? `${formatNumber(entry.bpm, 0)} BPM` : "--",
        isPresent(entry.bodyTemp) ? `${formatNumber(entry.bodyTemp, 1)} °C` : "--",
        isPresent(entry.roomTemp) ? `${formatNumber(entry.roomTemp, 1)} °C` : "--",
        isPresent(entry.humidity) ? `${formatNumber(entry.humidity, 0)} %` : "--",
      ];

      for (const text of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.appendChild(td);
      }

      el.logBody.appendChild(tr);
    }
  }

  async function loadLogs() {
    try {
      const res = await fetch("/api/logs", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (Array.isArray(data)) {
        scanLogs = data.map(normalizeLogEntry).filter(Boolean);
        cacheLogsLocal();
        renderLogs();
        return;
      }
    } catch {
      // Fallback to localStorage when server.py is unavailable
    }

    try {
      const cached = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
      if (Array.isArray(cached)) {
        scanLogs = cached.map(normalizeLogEntry).filter(Boolean);
      }
    } catch {
      scanLogs = [];
    }
    renderLogs();
  }

  async function saveScanLog(entry) {
    const normalized = normalizeLogEntry(entry);
    if (!normalized) return;

    scanLogs.push(normalized);
    cacheLogsLocal();
    renderLogs();

    try {
      const res = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(normalized),
      });
      if (!res.ok) {
        console.warn("POST /api/logs returned", res.status);
      }
    } catch (err) {
      console.warn("Saved locally only (server.py unreachable):", err);
    }
  }

  function escapeCsvCell(value) {
    const str = String(value ?? "");
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  }

  function exportCsv() {
    if (!scanLogs.length) {
      alert("No scan history to export yet.");
      return;
    }

    const header = ["Date & Time", "Pulse (BPM)", "Body Temp (C)", "Room Temp (C)", "Humidity (%)"];
    const rows = scanLogs.map((entry) => [
      escapeCsvCell(entry.time),
      escapeCsvCell(isPresent(entry.bpm) ? formatNumber(entry.bpm, 0) : ""),
      escapeCsvCell(isPresent(entry.bodyTemp) ? formatNumber(entry.bodyTemp, 1) : ""),
      escapeCsvCell(isPresent(entry.roomTemp) ? formatNumber(entry.roomTemp, 1) : ""),
      escapeCsvCell(isPresent(entry.humidity) ? formatNumber(entry.humidity, 0) : ""),
    ]);

    const csv = [header.join(","), ...rows.map((r) => r.join(","))].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const a = document.createElement("a");
    a.href = url;
    a.download = "shms-scan-history.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function clearLogs() {
    if (!scanLogs.length) return;
    if (!confirm("Clear all saved scan history?")) return;

    scanLogs = [];
    cacheLogsLocal();
    renderLogs();

    try {
      const res = await fetch("/api/logs", { method: "DELETE" });
      if (!res.ok) {
        console.warn("DELETE /api/logs returned", res.status);
      }
    } catch (err) {
      console.warn("Cleared local view only (server.py unreachable):", err);
    }
  }

  // ==================== Event Bindings ====================
  el.connectBtn?.addEventListener("click", () => {
    if (isConnected) {
      disconnectSerial();
    } else {
      connectSerial();
    }
  });

  el.startBtn?.addEventListener("click", () => {
    sendCommand("START");
  });

  el.exportBtn?.addEventListener("click", exportCsv);
  el.clearBtn?.addEventListener("click", clearLogs);

  if ("serial" in navigator) {
    navigator.serial.addEventListener("disconnect", (e) => {
      if (port && e.target === port) {
        disconnectSerial();
      }
    });
  }

  // ==================== Init ====================
  updateVirtualButtonUI();
  updateConnectionUI(false);
  applyStage("IDLE");
  loadLogs();
})();