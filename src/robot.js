export const JOINTS = Object.freeze([
  { id: "base", label: "Base", description: "Rotation axis" },
  { id: "shoulder", label: "Shoulder", description: "Upper arm axis" },
  { id: "elbow", label: "Elbow", description: "Forearm axis" },
  { id: "gripper", label: "Gripper", description: "End-effector axis" },
]);

export const COMMAND_TOPIC = "robot-arm/my-arm/cmd";
export const STATUS_TOPIC = "robot-arm/my-arm/status";
export const SETTINGS_KEY = "robotArm.settings.v1";
export const POSITIONS_KEY = "robotArm.positions.v1";

export function parseInteger(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value !== "string" || !/^-?\d+$/.test(value.trim())) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function isValidLimits(minValue, maxValue) {
  const min = parseInteger(minValue);
  const max = parseInteger(maxValue);
  return min !== null && max !== null && min >= 0 && max <= 180 && min < max;
}

export function isAngleWithinLimits(angleValue, minValue, maxValue) {
  const angle = parseInteger(angleValue);
  const min = parseInteger(minValue);
  const max = parseInteger(maxValue);
  return isValidLimits(min, max) && angle !== null && angle >= min && angle <= max;
}

export function createCommand(joint, angleValue, limits) {
  if (!JOINTS.some((item) => item.id === joint)) {
    throw new TypeError("Unknown joint.");
  }
  if (!limits || !isAngleWithinLimits(angleValue, limits.min, limits.max)) {
    throw new RangeError("Angle must be an integer within the configured joint limits.");
  }
  return { joint, angle: parseInteger(angleValue) };
}

export function validateStatusMessage(payload) {
  let message;
  try {
    message = JSON.parse(typeof payload === "string" ? payload : new TextDecoder().decode(payload));
  } catch {
    return null;
  }

  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return null;
  }
  if (message.type === "connection" && ["online", "offline"].includes(message.state)) {
    return { type: "connection", state: message.state };
  }
  if (
    message.type === "movement" &&
    JOINTS.some((joint) => joint.id === message.joint) &&
    Number.isInteger(message.angle) &&
    message.angle >= 0 &&
    message.angle <= 180 &&
    ["accepted", "rejected"].includes(message.result)
  ) {
    return {
      type: "movement",
      joint: message.joint,
      angle: message.angle,
      result: message.result,
    };
  }
  if (message.type === "error" && typeof message.message === "string" && message.message.length <= 160) {
    return { type: "error", message: message.message };
  }
  return null;
}

export function validateSavedPositions(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((position) => {
    if (
      !position ||
      typeof position !== "object" ||
      typeof position.id !== "string" ||
      typeof position.name !== "string" ||
      position.name.length < 1 ||
      position.name.length > 40 ||
      !position.angles ||
      typeof position.angles !== "object"
    ) {
      return false;
    }
    return JOINTS.every(
      ({ id }) =>
        Number.isInteger(position.angles[id]) &&
        position.angles[id] >= 0 &&
        position.angles[id] <= 180,
    );
  });
}
