import "./style.css";
import {
  COMMAND_TOPIC,
  JOINTS,
  POSITIONS_KEY,
  STATUS_TOPIC,
  SETTINGS_KEY,
  createCommand,
  isAngleWithinLimits,
  isValidLimits,
  parseInteger,
  validateSavedPositions,
  validateStatusMessage,
} from "./robot.js";
import { connectBroker, publishCommand, subscribeToStatus } from "./mqtt.js";

const $ = (selector) => document.querySelector(selector);
const jointControls = $("#joint-controls");
const calibrationControls = $("#calibration-controls");
const jointState = Object.fromEntries(
  JOINTS.map(({ id }) => [id, { lastConfirmed: null, timer: null, lastSentAt: 0 }]),
);

let client = null;
let paused = false;
let poseTimers = [];
let positions = loadJson(POSITIONS_KEY, []);
let homeConfirmationChange = false;

function loadJson(key, fallback) {
  try {
    const stored = localStorage.getItem(key);
    return stored ? JSON.parse(stored) : fallback;
  } catch {
    return fallback;
  }
}

function jointCard({ id, label, description }) {
  const card = document.createElement("article");
  card.className = "joint-card";
  card.dataset.joint = id;
  card.innerHTML = `
    <div class="joint-card-heading">
      <div><h3>${label}</h3><p>${description}</p></div>
      <span class="angle-readout" id="${id}-readout" aria-live="polite">--<small>°</small></span>
    </div>
    <label class="slider-label" for="${id}-slider">Target angle</label>
    <input class="joint-slider" id="${id}-slider" type="range" min="0" max="180" step="1" value="0" disabled aria-label="${label} target angle">
    <div class="joint-input-row">
      <label class="field angle-field"><span>Angle (°)</span>
        <input id="${id}-angle" type="number" min="0" max="180" step="1" inputmode="numeric" placeholder="—" disabled>
      </label>
      <button class="button button-move" type="button" data-move="${id}" disabled>Move</button>
    </div>
    <p class="joint-feedback" id="${id}-feedback">Set calibrated limits to enable.</p>
  `;
  return card;
}

function calibrationCard({ id, label }) {
  const card = document.createElement("fieldset");
  card.className = "calibration-card";
  card.innerHTML = `
    <legend>${label}</legend>
    <div class="calibration-fields">
      <label class="field"><span>Min °</span><input data-limit="${id}-min" type="number" min="0" max="179" step="1" inputmode="numeric" placeholder="—"></label>
      <label class="field"><span>Max °</span><input data-limit="${id}-max" type="number" min="1" max="180" step="1" inputmode="numeric" placeholder="—"></label>
      <label class="field"><span>Home °</span><input data-home="${id}" type="number" min="0" max="180" step="1" inputmode="numeric" placeholder="—"></label>
    </div>
    <p class="calibration-feedback" id="${id}-calibration-feedback">Unconfigured</p>
  `;
  return card;
}

JOINTS.forEach((joint) => {
  jointControls.append(jointCard(joint));
  calibrationControls.append(calibrationCard(joint));
});

function getLimits(joint) {
  return {
    min: $(`[data-limit="${joint}-min"]`).value,
    max: $(`[data-limit="${joint}-max"]`).value,
  };
}

function currentAngle(joint) {
  return parseInteger($(`#${joint}-angle`).value);
}

function calibrationIsValid(joint) {
  const limits = getLimits(joint);
  const home = $(`[data-home="${joint}"]`).value;
  return isValidLimits(limits.min, limits.max) && isAngleWithinLimits(home, limits.min, limits.max);
}

function allLimitsValid() {
  return JOINTS.every(({ id }) => isValidLimits(getLimits(id).min, getLimits(id).max));
}

function allHomeValid() {
  return JOINTS.every(({ id }) => calibrationIsValid(id));
}

function setToast(message, isError = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.toggle("toast-error", isError);
  toast.classList.add("toast-visible");
  clearTimeout(setToast.timer);
  setToast.timer = setTimeout(() => toast.classList.remove("toast-visible"), 4200);
}

function setConnectionState(state, message = state.toUpperCase()) {
  $("#connection-badge").dataset.state = state;
  $("#connection-label").textContent = message;
  const connected = state === "online";
  $("#connect-button").disabled = connected || state === "connecting" || state === "reconnecting";
  $("#disconnect-button").disabled = !client;
  $("#stop-button").disabled = !connected && !paused;
  updateMoveButtons();
  renderPositions();
}

function updateMoveButtons() {
  const connected = Boolean(client?.connected);
  JOINTS.forEach(({ id }) => {
    const validLimits = isValidLimits(getLimits(id).min, getLimits(id).max);
    const angle = currentAngle(id);
    const validAngle = validLimits && isAngleWithinLimits(angle, getLimits(id).min, getLimits(id).max);
    $(`#${id}-slider`).disabled = !validLimits || !connected || paused;
    $(`#${id}-angle`).disabled = !validLimits || paused;
    $(`[data-move="${id}"]`).disabled = !validAngle || !connected || paused;
    $(`#${id}-feedback`).textContent = !validLimits
      ? "Set valid calibrated limits to enable."
      : validAngle
        ? connected ? "Ready for manual command." : "Connect to send a command."
        : "Enter an angle within the configured limits.";
  });
  $("#home-button").disabled = !client?.connected || paused || !homeConfirmationChange || !allHomeValid();
  $("#save-position-button").disabled = paused || !allTargetsValid();
}

function allTargetsValid() {
  return JOINTS.every(({ id }) => {
    const limits = getLimits(id);
    return isAngleWithinLimits(currentAngle(id), limits.min, limits.max);
  });
}

function persistSettings() {
  const settings = {
    limits: Object.fromEntries(JOINTS.map(({ id }) => [id, getLimits(id)])),
    home: Object.fromEntries(JOINTS.map(({ id }) => [id, $(`[data-home="${id}"]`).value])),
    homeConfirmed: $("#home-confirmation").checked,
  };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    setToast("Could not save calibration settings in this browser.", true);
  }
}

function restoreSettings() {
  const saved = loadJson(SETTINGS_KEY, null);
  if (!saved || typeof saved !== "object") return;
  JOINTS.forEach(({ id }) => {
    const limits = saved.limits?.[id];
    if (limits && isValidLimits(limits.min, limits.max)) {
      $(`[data-limit="${id}-min"]`).value = limits.min;
      $(`[data-limit="${id}-max"]`).value = limits.max;
      const slider = $(`#${id}-slider`);
      slider.min = String(limits.min);
      slider.max = String(limits.max);
      slider.value = String(limits.min);
      $(`#${id}-angle`).min = String(limits.min);
      $(`#${id}-angle`).max = String(limits.max);
    }
    const home = saved.home?.[id];
    if (parseInteger(home) !== null) $(`[data-home="${id}"]`).value = home;
  });
  $("#home-confirmation").checked = saved.homeConfirmed === true && allHomeValid();
  homeConfirmationChange = $("#home-confirmation").checked;
}

function restorePositions() {
  positions = validateSavedPositions(positions);
  renderPositions();
}

function renderPositions() {
  const list = $("#position-list");
  list.replaceChildren();
  if (!positions.length) {
    const empty = document.createElement("li");
    empty.className = "empty-position";
    empty.textContent = "No saved positions yet.";
    list.append(empty);
    return;
  }
  positions.forEach((position) => {
    const item = document.createElement("li");
    item.className = "position-item";
    const details = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = position.name;
    const angles = document.createElement("span");
    angles.textContent = JOINTS.map(({ id }) => `${id}: ${position.angles[id]}°`).join(" · ");
    details.append(name, angles);
    const actions = document.createElement("div");
    actions.className = "position-actions";
    const replay = document.createElement("button");
    replay.type = "button";
    replay.className = "text-button";
    replay.textContent = "Replay";
    replay.disabled = !client?.connected || paused || !positionWithinCurrentLimits(position);
    replay.addEventListener("click", () => replayPosition(position));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button text-danger";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      positions = positions.filter((entry) => entry.id !== position.id);
      savePositions();
    });
    actions.append(replay, remove);
    item.append(details, actions);
    list.append(item);
  });
}

function positionWithinCurrentLimits(position) {
  return JOINTS.every(({ id }) => {
    const limits = getLimits(id);
    return isAngleWithinLimits(position.angles[id], limits.min, limits.max);
  });
}

function savePositions() {
  try {
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(positions));
  } catch {
    setToast("Could not save positions in this browser.", true);
  }
  renderPositions();
}

function sendOne(joint, rawAngle) {
  if (paused) throw new Error("Commands are paused. Resume before sending another command.");
  const limits = getLimits(joint);
  const command = createCommand(joint, rawAngle, limits);
  publishCommand(client, command);
  $("#command-status").textContent = `Sent ${command.joint} → ${command.angle}° to ${COMMAND_TOPIC} (QoS 0, not retained).`;
  return command;
}

function sendPose(angles, label) {
  if (!client?.connected || paused) {
    setToast("Connect and resume commands before moving the arm.", true);
    return;
  }
  if (!JOINTS.every(({ id }) => {
    const limits = getLimits(id);
    return isAngleWithinLimits(angles[id], limits.min, limits.max);
  })) {
    setToast("This pose is outside the current calibrated limits.", true);
    renderPositions();
    return;
  }
  clearCommandTimers();
  poseTimers.forEach(clearTimeout);
  poseTimers = [];
  JOINTS.forEach(({ id }, index) => {
    const timer = setTimeout(() => {
      poseTimers = poseTimers.filter((pending) => pending !== timer);
      if (!client?.connected || paused) return;
      try {
        sendOne(id, angles[id]);
        $(`#${id}-angle`).value = String(angles[id]);
        $(`#${id}-slider`).value = String(angles[id]);
        updateMoveButtons();
      } catch (error) {
        setToast(error.message, true);
      }
    }, index * 250);
    poseTimers.push(timer);
  });
  $("#command-status").textContent = `Sending ${label} as four sequential joint commands.`;
}

function replayPosition(position) {
  sendPose(position.angles, `“${position.name}”`);
}

function clearCommandTimers() {
  JOINTS.forEach(({ id }) => {
    clearTimeout(jointState[id].timer);
    jointState[id].timer = null;
  });
  poseTimers.forEach(clearTimeout);
  poseTimers = [];
}

function publishSliderValue(joint) {
  const state = jointState[joint];
  const now = Date.now();
  const remaining = Math.max(0, 120 - (now - state.lastSentAt));
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!client?.connected || paused) return;
    try {
      const angle = $(`#${joint}-slider`).value;
      sendOne(joint, angle);
      $(`#${joint}-angle`).value = angle;
      state.lastSentAt = Date.now();
      updateMoveButtons();
    } catch (error) {
      setToast(error.message, true);
    }
  }, remaining);
}

function handleStatus(payload) {
  const message = validateStatusMessage(payload);
  if (!message) {
    setToast("Ignored an invalid MQTT status message.", true);
    return;
  }
  if (message.type === "connection") {
    $("#command-status").textContent = `ESP32 reports ${message.state}.`;
  } else if (message.type === "movement") {
    const limits = getLimits(message.joint);
    if (message.result === "accepted" && isAngleWithinLimits(message.angle, limits.min, limits.max)) {
      jointState[message.joint].lastConfirmed = message.angle;
      $(`#${message.joint}-readout`).innerHTML = `${message.angle}<small>°</small>`;
    } else {
      $("#command-status").textContent = `ESP32 rejected ${message.joint} → ${message.angle}°; check device calibration.`;
    }
  } else {
    $("#command-status").textContent = `ESP32: ${message.message}`;
  }
}

function disconnect() {
  clearCommandTimers();
  if (client) {
    const oldClient = client;
    client = null;
    oldClient.end(true);
  }
  $("#mqtt-password").value = "";
  setConnectionState("offline", "OFFLINE");
  renderPositions();
}

$("#connection-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (client) disconnect();
  try {
    client = connectBroker({
      host: $("#broker-host").value,
      port: $("#broker-port").value,
      path: $("#broker-path").value,
      username: $("#mqtt-username").value,
      password: $("#mqtt-password").value,
    });
  } catch (error) {
    client = null;
    setToast(error.message, true);
    setConnectionState("offline");
    return;
  }
  setConnectionState("connecting", "CONNECTING");
  client.on("connect", () => {
    setConnectionState("online", "ONLINE");
    setToast("Connected securely. No movement command was sent.");
    subscribeToStatus(client, (error) => {
      if (error) setToast(`Status subscription failed: ${error.message}`, true);
    });
  });
  client.on("reconnect", () => {
    clearCommandTimers();
    setConnectionState("reconnecting", "RECONNECTING");
  });
  client.on("offline", () => {
    clearCommandTimers();
    setConnectionState("offline", "OFFLINE");
  });
  client.on("close", () => {
    if (client) {
      clearCommandTimers();
      setConnectionState("offline", "OFFLINE");
    }
  });
  client.on("error", (error) => setToast(`MQTT: ${error.message}`, true));
  client.on("message", (topic, payload) => {
    if (topic === STATUS_TOPIC) handleStatus(payload);
  });
  updateMoveButtons();
});

$("#disconnect-button").addEventListener("click", disconnect);

JOINTS.forEach(({ id }) => {
  const slider = $(`#${id}-slider`);
  const angleInput = $(`#${id}-angle`);
  slider.addEventListener("input", () => {
    angleInput.value = slider.value;
    updateMoveButtons();
    if (client?.connected && !paused) publishSliderValue(id);
  });
  angleInput.addEventListener("input", () => {
    clearTimeout(jointState[id].timer);
    jointState[id].timer = null;
    const value = parseInteger(angleInput.value);
    const limits = getLimits(id);
    if (isAngleWithinLimits(value, limits.min, limits.max)) slider.value = String(value);
    updateMoveButtons();
  });
  $(`[data-move="${id}"]`).addEventListener("click", () => {
    try {
      const command = sendOne(id, angleInput.value);
      slider.value = String(command.angle);
      jointState[id].lastSentAt = Date.now();
    } catch (error) {
      setToast(error.message, true);
    }
  });
});

calibrationControls.addEventListener("input", (event) => {
  const target = event.target;
  const limitJoint = target.dataset.limit?.replace(/-(min|max)$/, "");
  const homeJoint = target.dataset.home;
  const joint = limitJoint || homeJoint;
  if (joint) {
    clearCommandTimers();
    const limits = getLimits(joint);
    const valid = isValidLimits(limits.min, limits.max);
    if (valid) {
      const min = parseInteger(limits.min);
      const max = parseInteger(limits.max);
      const slider = $(`#${joint}-slider`);
      slider.min = String(min);
      slider.max = String(max);
      const existing = parseInteger(slider.value);
      slider.value = String(existing === null ? min : Math.max(min, Math.min(max, existing)));
      $(`#${joint}-angle`).min = String(min);
      $(`#${joint}-angle`).max = String(max);
      $(`#${joint}-calibration-feedback`).textContent = calibrationIsValid(joint)
        ? `Configured ${min}°–${max}°; home ${$(`[data-home="${joint}"]`).value}°.`
        : `Limits set to ${min}°–${max}°. Choose a home angle within range.`;
    } else {
      $(`#${joint}-calibration-feedback`).textContent = "Enter integer limits with min < max, within 0°–180°.";
    }
    $("#home-confirmation").checked = false;
    homeConfirmationChange = false;
    persistSettings();
    updateMoveButtons();
    renderPositions();
  }
});

$("#home-confirmation").addEventListener("change", (event) => {
  homeConfirmationChange = event.target.checked && allHomeValid();
  if (event.target.checked && !allHomeValid()) {
    event.target.checked = false;
    setToast("Set valid limits and a home angle for all four joints first.", true);
  }
  persistSettings();
  updateMoveButtons();
});

$("#home-button").addEventListener("click", () => {
  if (!homeConfirmationChange || !allHomeValid()) return;
  const angles = Object.fromEntries(JOINTS.map(({ id }) => [id, parseInteger($(`[data-home="${id}"]`).value)]));
  sendPose(angles, "calibrated home");
});

$("#save-position-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!allTargetsValid()) {
    setToast("Enter a valid target angle for all four joints before saving.", true);
    return;
  }
  const name = $("#position-name").value.trim();
  if (!name) return;
  positions.unshift({
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    name,
    angles: Object.fromEntries(JOINTS.map(({ id }) => [id, currentAngle(id)])),
  });
  positions = positions.slice(0, 20);
  savePositions();
  $("#position-name").value = "";
  setToast(`Saved “${name}” in this browser.`);
});

$("#stop-button").addEventListener("click", () => {
  paused = !paused;
  clearCommandTimers();
  $("#stop-button").textContent = paused ? "Resume commands" : "Pause commands";
  $("#stop-button").classList.toggle("button-resume", paused);
  $("#command-status").textContent = paused
    ? "Sending paused locally. This does not stop a servo already moving."
    : "Sending resumed. No command was sent.";
  updateMoveButtons();
  renderPositions();
});

restoreSettings();
restorePositions();
updateMoveButtons();
setConnectionState("offline");
