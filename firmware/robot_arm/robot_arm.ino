#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <ESP32Servo.h>
#include <string.h>
#include <math.h>
#include <time.h>

#include "secrets.h"

#define BASE_SERVO_GPIO 13
#define SHOULDER_SERVO_GPIO 14
#define ELBOW_SERVO_GPIO 25
#define GRIPPER_SERVO_GPIO 26
#define ARM_ENABLE_GPIO 33
#define MQTT_TLS_PORT 8883

#define BASE_MIN_ANGLE -1
#define BASE_MAX_ANGLE -1
#define SHOULDER_MIN_ANGLE -1
#define SHOULDER_MAX_ANGLE -1
#define ELBOW_MIN_ANGLE -1
#define ELBOW_MAX_ANGLE -1
#define GRIPPER_MIN_ANGLE -1
#define GRIPPER_MAX_ANGLE -1

#define SERVO_CALIBRATION_CONFIRMED false

static const char COMMAND_TOPIC[] = "robot-arm/my-arm/cmd";
static const char STATUS_TOPIC[] = "robot-arm/my-arm/status";
static const unsigned long WIFI_RETRY_MS = 10000;
static const unsigned long MQTT_RETRY_MS = 5000;
static const char OFFLINE_WILL[] = "{\"type\":\"connection\",\"state\":\"offline\"}";

struct Joint {
  const char *name;
  uint8_t gpio;
  int minAngle;
  int maxAngle;
  Servo *servo;
};

Servo baseServo;
Servo shoulderServo;
Servo elbowServo;
Servo gripperServo;

Joint joints[] = {
    {"base", BASE_SERVO_GPIO, BASE_MIN_ANGLE, BASE_MAX_ANGLE, &baseServo},
    {"shoulder", SHOULDER_SERVO_GPIO, SHOULDER_MIN_ANGLE, SHOULDER_MAX_ANGLE, &shoulderServo},
    {"elbow", ELBOW_SERVO_GPIO, ELBOW_MIN_ANGLE, ELBOW_MAX_ANGLE, &elbowServo},
    {"gripper", GRIPPER_SERVO_GPIO, GRIPPER_MIN_ANGLE, GRIPPER_MAX_ANGLE, &gripperServo},
};
static const size_t JOINT_COUNT = sizeof(joints) / sizeof(joints[0]);

WiFiClientSecure secureClient;
PubSubClient mqttClient(secureClient);
unsigned long lastWiFiAttempt = 0;
unsigned long lastMqttAttempt = 0;
bool armSwitchObservedReleased = false;
bool armEnabled = false;
bool mqttWasConnected = false;
bool ntpSyncStarted = false;
bool tlsTimeWaitLogged = false;

bool hasText(const char *value) {
  return value != nullptr && value[0] != '\0';
}

bool hasTrustedCertificate() {
  return hasText(BROKER_CA_CERT) &&
         strstr(BROKER_CA_CERT, "-----BEGIN CERTIFICATE-----") != nullptr &&
         strstr(BROKER_CA_CERT, "-----END CERTIFICATE-----") != nullptr &&
         strstr(BROKER_CA_CERT, "REPLACE_WITH") == nullptr;
}

bool deviceCredentialsReady() {
  return hasText(WIFI_SSID) && hasText(WIFI_PASSWORD) && hasText(MQTT_HOST) &&
         hasText(MQTT_USERNAME) && hasText(MQTT_PASSWORD) && hasTrustedCertificate();
}

bool jointLimitsReady(const Joint &joint) {
  return joint.minAngle >= 0 && joint.maxAngle <= 180 &&
         joint.minAngle < joint.maxAngle;
}

bool calibrationReady() {
  if (!SERVO_CALIBRATION_CONFIRMED) {
    return false;
  }
  for (size_t i = 0; i < JOINT_COUNT; ++i) {
    if (!jointLimitsReady(joints[i])) {
      return false;
    }
    if (joints[i].gpio == ARM_ENABLE_GPIO) {
      return false;
    }
    for (size_t j = i + 1; j < JOINT_COUNT; ++j) {
      if (joints[i].gpio == joints[j].gpio) {
        return false;
      }
    }
  }
  return true;
}

void publishError(const char *message) {
  if (!mqttClient.connected()) {
    return;
  }
  StaticJsonDocument<192> status;
  status["type"] = "error";
  status["message"] = message;
  char payload[192];
  serializeJson(status, payload, sizeof(payload));
  if (!mqttClient.publish(STATUS_TOPIC, payload, false)) {
    Serial.println("Failed to publish MQTT error status.");
  }
}

void publishConnectionStatus(const char *state) {
  if (!mqttClient.connected()) {
    return;
  }
  StaticJsonDocument<96> status;
  status["type"] = "connection";
  status["state"] = state;
  char payload[96];
  serializeJson(status, payload, sizeof(payload));
  if (!mqttClient.publish(STATUS_TOPIC, payload, true)) {
    Serial.println("Failed to publish MQTT connection status.");
  }
}

void publishMovementStatus(const char *jointName, int angle, const char *result) {
  if (!mqttClient.connected()) {
    return;
  }
  StaticJsonDocument<128> status;
  status["type"] = "movement";
  status["joint"] = jointName;
  status["angle"] = angle;
  status["result"] = result;
  char payload[128];
  serializeJson(status, payload, sizeof(payload));
  if (!mqttClient.publish(STATUS_TOPIC, payload, false)) {
    Serial.println("Failed to publish MQTT movement status.");
  }
}

Joint *findJoint(const char *name) {
  if (name == nullptr) {
    return nullptr;
  }
  for (size_t i = 0; i < JOINT_COUNT; ++i) {
    if (strcmp(joints[i].name, name) == 0) {
      return &joints[i];
    }
  }
  return nullptr;
}

void onMessage(char *topic, byte *payload, unsigned int length) {
  if (strcmp(topic, COMMAND_TOPIC) != 0 || length == 0 || length > 256) {
    publishError("Rejected malformed or unexpected command.");
    return;
  }

  StaticJsonDocument<192> command;
  const DeserializationError parseError = deserializeJson(command, payload, length);
  if (parseError || !command.is<JsonObject>()) {
    publishError("Rejected invalid JSON command.");
    return;
  }

  const char *jointName = command["joint"].is<const char *>()
                              ? command["joint"].as<const char *>()
                              : nullptr;
  Joint *joint = findJoint(jointName);
  if (joint == nullptr || !command["angle"].is<double>()) {
    publishError("Rejected command: unknown joint or non-integer angle.");
    return;
  }
  const double numericAngle = command["angle"].as<double>();
  if (!isfinite(numericAngle) || floor(numericAngle) != numericAngle ||
      numericAngle < 0 || numericAngle > 180) {
    publishError("Rejected command: angle must be an integer from 0 to 180.");
    return;
  }
  const int angle = static_cast<int>(numericAngle);

  if (!calibrationReady()) {
    publishMovementStatus(jointName, angle, "rejected");
    publishError("Movement rejected: firmware calibration is not confirmed.");
    Serial.println("Rejected movement: calibration is not confirmed/configured.");
    return;
  }
  if (angle < joint->minAngle || angle > joint->maxAngle) {
    publishMovementStatus(jointName, angle, "rejected");
    Serial.printf("Rejected %s angle %d: configured range is %d..%d.\n",
                  jointName, angle, joint->minAngle, joint->maxAngle);
    return;
  }
  if (!armEnabled) {
    publishMovementStatus(jointName, angle, "rejected");
    publishError("Movement rejected: physical arm interlock is not armed.");
    Serial.println("Rejected movement: release then press the arm-enable switch.");
    return;
  }

  if (!joint->servo->attached()) {
    joint->servo->setPeriodHertz(50);
    joint->servo->attach(joint->gpio);
  }
  joint->servo->write(angle);
  publishMovementStatus(jointName, angle, "accepted");
  Serial.printf("Accepted %s angle %d degrees.\n", jointName, angle);
}

void updatePhysicalInterlock() {
  const bool switchReleased = digitalRead(ARM_ENABLE_GPIO) == HIGH;
  if (switchReleased) {
    armEnabled = false;
    armSwitchObservedReleased = true;
    return;
  }
  if (armSwitchObservedReleased && mqttClient.connected() && calibrationReady()) {
    if (!armEnabled) {
      Serial.println("Physical arm interlock enabled for this MQTT session.");
    }
    armEnabled = true;
  }
}

void connectWiFiWhenReady() {
  if (WiFi.status() == WL_CONNECTED || !deviceCredentialsReady()) {
    return;
  }
  const unsigned long now = millis();
  if (now - lastWiFiAttempt < WIFI_RETRY_MS && lastWiFiAttempt != 0) {
    return;
  }
  lastWiFiAttempt = now;
  Serial.printf("Connecting to Wi-Fi SSID '%s'...\n", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void connectMqttWhenReady() {
  if (WiFi.status() != WL_CONNECTED || mqttClient.connected() ||
      !deviceCredentialsReady()) {
    return;
  }
  if (time(nullptr) < 1700000000) {
    if (!tlsTimeWaitLogged) {
      Serial.println("Waiting for network time before validating the MQTT TLS certificate.");
      tlsTimeWaitLogged = true;
    }
    return;
  }
  const unsigned long now = millis();
  if (now - lastMqttAttempt < MQTT_RETRY_MS && lastMqttAttempt != 0) {
    return;
  }
  lastMqttAttempt = now;

  const String clientId = String("esp32-robot-arm-") +
                          WiFi.macAddress().substring(9);
  Serial.printf("Connecting securely to MQTT host '%s'...\n", MQTT_HOST);
  if (mqttClient.connect(clientId.c_str(), MQTT_USERNAME, MQTT_PASSWORD,
                         STATUS_TOPIC, 0, true, OFFLINE_WILL)) {
    Serial.println("MQTT connected; subscribing to command topic.");
    armEnabled = false;
    armSwitchObservedReleased = false;
    mqttClient.subscribe(COMMAND_TOPIC, 0);
    publishConnectionStatus("online");
    if (!calibrationReady()) {
      publishError("Device connected but servo calibration is not confirmed/configured.");
      Serial.println("Calibration gate is closed; configure limits and confirm calibration.");
    }
  } else {
    Serial.printf("MQTT connection failed, state=%d. Retry scheduled.\n",
                  mqttClient.state());
  }
}

void setup() {
  Serial.begin(115200);
  delay(50);
  pinMode(ARM_ENABLE_GPIO, INPUT_PULLUP);
  WiFi.mode(WIFI_STA);
  mqttClient.setServer(MQTT_HOST, MQTT_TLS_PORT);
  mqttClient.setCallback(onMessage);
  mqttClient.setBufferSize(384);
  mqttClient.setKeepAlive(30);

  if (hasTrustedCertificate()) {
    secureClient.setCACert(BROKER_CA_CERT);
  } else {
    Serial.println("TLS CA certificate missing/invalid; secure MQTT is disabled.");
  }
  if (!deviceCredentialsReady()) {
    Serial.println("Configure local secrets.h with Wi-Fi, MQTT, and broker CA values.");
  }
  if (!calibrationReady()) {
    Serial.println("Servos remain unattached: calibration is not confirmed/configured.");
  }
  Serial.println("Boot complete; no servo position command was issued.");
}

void loop() {
  connectWiFiWhenReady();
  if (WiFi.status() == WL_CONNECTED) {
    if (!ntpSyncStarted) {
      configTime(0, 0, "pool.ntp.org", "time.nist.gov");
      ntpSyncStarted = true;
      Serial.println("Synchronizing system time for TLS certificate validation.");
    }
    connectMqttWhenReady();
    mqttClient.loop();
  }

  const bool mqttConnected = mqttClient.connected();
  if (mqttWasConnected && !mqttConnected) {
    armEnabled = false;
    armSwitchObservedReleased = false;
    Serial.println("MQTT disconnected; physical re-arm is required after reconnect.");
  }
  mqttWasConnected = mqttConnected;
  updatePhysicalInterlock();
  delay(2);
}
