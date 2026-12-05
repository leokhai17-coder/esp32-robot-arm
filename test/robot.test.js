import test from "node:test";
import assert from "node:assert/strict";
import {
  createCommand,
  isAngleWithinLimits,
  isValidLimits,
  validateSavedPositions,
  validateStatusMessage,
} from "../src/robot.js";
import { buildBrokerUrl, publishCommand } from "../src/mqtt.js";

test("joint commands require known joints and configured per-joint limits", () => {
  assert.deepEqual(createCommand("shoulder", "91", { min: "30", max: "120" }), {
    joint: "shoulder",
    angle: 91,
  });
  assert.throws(() => createCommand("shoulder", 121, { min: 30, max: 120 }), RangeError);
  assert.throws(() => createCommand("wrist", 90, { min: 0, max: 180 }), TypeError);
  assert.throws(() => createCommand("base", 90, { min: "", max: "" }), RangeError);
});

test("movement publication uses the shared JSON topic contract without retention", () => {
  let published;
  const client = {
    connected: true,
    publish(...args) {
      published = args;
    },
  };
  publishCommand(client, createCommand("base", 45, { min: 10, max: 90 }));
  assert.equal(published[0], "robot-arm/my-arm/cmd");
  assert.equal(published[1], '{"joint":"base","angle":45}');
  assert.deepEqual(published[2], { qos: 0, retain: false });
  assert.throws(() => publishCommand({ connected: false }, { joint: "base", angle: 45 }), /disconnected/);
});

test("limits and angles reject non-integers and inverted or out-of-range limits", () => {
  assert.equal(isValidLimits("10", "170"), true);
  assert.equal(isValidLimits("170", "10"), false);
  assert.equal(isValidLimits("0", "181"), false);
  assert.equal(isAngleWithinLimits("90.5", 0, 180), false);
  assert.equal(isAngleWithinLimits(10, 10, 120), true);
});

test("broker URL only allows secure WebSocket host, port, and path input", () => {
  assert.equal(buildBrokerUrl("cluster.hivemq.cloud", 8884, "/mqtt"), "wss://cluster.hivemq.cloud:8884/mqtt");
  assert.throws(() => buildBrokerUrl("wss://evil.test", 8884, "/mqtt"), TypeError);
  assert.throws(() => buildBrokerUrl("cluster.hivemq.cloud", 8884, "/mqtt?x=1"), TypeError);
  assert.throws(() => buildBrokerUrl("cluster.hivemq.cloud", 70000, "/mqtt"), RangeError);
});

test("incoming status messages and saved poses are shape-checked", () => {
  assert.deepEqual(validateStatusMessage('{"type":"movement","joint":"base","angle":90,"result":"accepted"}'), {
    type: "movement",
    joint: "base",
    angle: 90,
    result: "accepted",
  });
  assert.equal(validateStatusMessage('{"type":"movement","joint":"base","angle":181,"result":"accepted"}'), null);
  assert.equal(validateStatusMessage('{"type":"connection","state":"unknown"}'), null);
  assert.equal(validateSavedPositions([{ id: "1", name: "Home", angles: { base: 0, shoulder: 20, elbow: 30, gripper: 40 } }]).length, 1);
  assert.equal(validateSavedPositions([{ id: "2", name: "Bad", angles: { base: 0 } }]).length, 0);
});
