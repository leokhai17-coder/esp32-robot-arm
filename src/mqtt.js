import mqtt from "mqtt";
import { COMMAND_TOPIC, STATUS_TOPIC } from "./robot.js";

export function buildBrokerUrl(hostValue, portValue, pathValue) {
  const host = hostValue.trim();
  const port = Number(portValue);
  const path = pathValue.trim();
  const hostnamePattern =
    /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/;

  if (!hostnamePattern.test(host)) {
    throw new TypeError("Enter a broker hostname without a protocol or path.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError("WebSocket port must be an integer from 1 to 65535.");
  }
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(path) || path.includes("//")) {
    throw new TypeError("WebSocket path must start with / and contain no query or fragment.");
  }

  const url = new URL(`wss://${host}:${port}${path}`);
  if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash) {
    throw new TypeError("Broker connection must use a secure WebSocket URL.");
  }
  return url.toString();
}

function createClientId() {
  const suffix = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID().replaceAll("-", "")
    : Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)))
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("");
  return `robot-arm-web-${suffix}`;
}

export function connectBroker({ host, port, path, username, password }) {
  const url = buildBrokerUrl(host, port, path);
  if (!username.trim() || !password) {
    throw new TypeError("Enter the dedicated browser MQTT username and password.");
  }

  return mqtt.connect(url, {
    clientId: createClientId(),
    username: username.trim(),
    password,
    clean: true,
    connectTimeout: 10_000,
    keepalive: 30,
    reconnectPeriod: 3_000,
    resubscribe: false,
  });
}

export function subscribeToStatus(client, callback) {
  client.subscribe(STATUS_TOPIC, { qos: 0 }, (error) => {
    if (error) callback(error);
  });
}

export function publishCommand(client, command) {
  if (!client?.connected) {
    throw new Error("Cannot publish while disconnected.");
  }
  client.publish(COMMAND_TOPIC, JSON.stringify(command), { qos: 0, retain: false });
}
