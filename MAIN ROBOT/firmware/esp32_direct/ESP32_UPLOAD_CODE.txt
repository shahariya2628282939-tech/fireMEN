/*
 * Direct ESP32 fire-fighting robot firmware.
 * Receives dashboard commands over the project's Socket.IO device protocol,
 * drives the listed sensors and actuators directly, and reports live telemetry.
 * WhatsApp fire alerts are sent by the control server, not by this device.
 *
 * Arduino Library Manager dependencies:
 *   - WebSockets by Markus Sattler (Links2004)
 *   - ArduinoJson 7
 *   - TinyGPSPlus by Mikal Hart
 *   - ESP32Servo
 *
 * Copy config.example.h to config.h before compiling. Select an ESP32 Dev
 * Module board; do not upload this sketch to the UNO.
 */

#include <WiFi.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <TinyGPSPlus.h>
#include <ESP32Servo.h>
#include "config.h"

WebSocketsClient ws;
HardwareSerial GpsSerial(2);
TinyGPSPlus gps;
Servo nozzle;

enum Mode : uint8_t { MODE_MANUAL, MODE_AUTO };
enum Move : uint8_t { MV_STOP, MV_FORWARD, MV_BACKWARD, MV_LEFT, MV_RIGHT };
enum AvoidPhase : uint8_t { AVOID_NONE, AVOID_REVERSE, AVOID_TURN };

Mode mode = MODE_MANUAL;
Move movement = MV_STOP;
AvoidPhase avoidPhase = AVOID_NONE;
bool socketConnected = false;
bool manualPumpRequested = false;
bool pumpOn = false;
bool turnRightNext = true;
bool nozzleIncreasing = true;
wl_status_t lastLoggedWifiStatus = WL_IDLE_STATUS;
int nozzleAngle = 90;
float obstacleCm = 0;
unsigned long movementLeaseMs = 750;
unsigned long moveLeaseUntil = 0;
unsigned long pumpStartedAt = 0;
unsigned long pumpLockedUntil = 0;
unsigned long lastFireSeenAt = 0;
unsigned long lastTelemetryAt = 0;
unsigned long lastSonarAt = 0;
unsigned long lastNozzleAt = 0;
unsigned long avoidPhaseUntil = 0;
String pumpMissionId;

static bool reached(unsigned long now, unsigned long target) {
  return static_cast<long>(now - target) >= 0;
}

static bool flameActive(int pin) {
  const int level = digitalRead(pin);
  return FLAME_ACTIVE_LOW ? level == LOW : level == HIGH;
}

static bool leftFire() { return flameActive(PIN_FLAME_LEFT); }
static bool frontFire() { return flameActive(PIN_FLAME_FRONT); }
static bool rightFire() { return flameActive(PIN_FLAME_RIGHT); }
static bool fireDetected() { return leftFire() || frontFire() || rightFire(); }

static const char* moveName(Move move) {
  switch (move) {
    case MV_FORWARD: return "FORWARD";
    case MV_BACKWARD: return "BACKWARD";
    case MV_LEFT: return "LEFT";
    case MV_RIGHT: return "RIGHT";
    default: return "STOP";
  }
}

static void setMove(Move next) {
  movement = next;
  bool a1 = false, a2 = false, b1 = false, b2 = false;
  switch (next) {
    case MV_FORWARD:  a1 = true; b2 = true; break;
    case MV_BACKWARD: a2 = true; b1 = true; break;
    case MV_LEFT:     a1 = true; b1 = true; break;
    case MV_RIGHT:    a2 = true; b2 = true; break;
    default: break;
  }
  // Both motor channels are reversed for this chassis' wiring.
  const bool leftDirection = a1;
  a1 = a2;
  a2 = leftDirection;
  const bool rightDirection = b1;
  b1 = b2;
  b2 = rightDirection;

  digitalWrite(PIN_MOTOR_IN1, a1);
  digitalWrite(PIN_MOTOR_IN2, a2);
  digitalWrite(PIN_MOTOR_IN3, b1);
  digitalWrite(PIN_MOTOR_IN4, b2);
  digitalWrite(PIN_MOTOR_ENA, next == MV_STOP ? LOW : HIGH);
  digitalWrite(PIN_MOTOR_ENB, next == MV_STOP ? LOW : HIGH);
}

static void setPump(bool on) {
  const unsigned long now = millis();
  if (on) {
    if (pumpOn || !reached(now, pumpLockedUntil)) return;
    pumpOn = true;
    pumpStartedAt = now;
  } else {
    if (!pumpOn) return;
    pumpOn = false;
    pumpLockedUntil = now + PUMP_COOLDOWN_MS;
  }
  digitalWrite(PIN_PUMP_DRIVER, pumpOn ? HIGH : LOW);
}

static void stopOutputs() {
  setMove(MV_STOP);
  manualPumpRequested = false;
  pumpMissionId = "";
  setPump(false);
  avoidPhase = AVOID_NONE;
}

static void setMode(Mode next) {
  mode = next;
  stopOutputs();
  if (mode == MODE_AUTO) moveLeaseUntil = 0;
}

static void updateNozzle(unsigned long now) {
  if (!pumpOn || now - lastNozzleAt < 50) return;
  lastNozzleAt = now;
  nozzleAngle += nozzleIncreasing ? 3 : -3;
  if (nozzleAngle >= 140) {
    nozzleAngle = 140;
    nozzleIncreasing = false;
  } else if (nozzleAngle <= 40) {
    nozzleAngle = 40;
    nozzleIncreasing = true;
  }
  nozzle.write(nozzleAngle);
}

static void readUltrasonic(unsigned long now) {
  if (now - lastSonarAt < 120) return;
  lastSonarAt = now;
  digitalWrite(PIN_ULTRASONIC_TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(PIN_ULTRASONIC_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PIN_ULTRASONIC_TRIG, LOW);
  const unsigned long duration = pulseIn(PIN_ULTRASONIC_ECHO, HIGH, 25000UL);
  obstacleCm = duration == 0 ? 0 : duration * 0.0343f / 2.0f;
}

static void runAutopilot(unsigned long now, bool fire) {
  if (fire) {
    avoidPhase = AVOID_NONE;
    setMove(MV_STOP);
    return;
  }

  if (avoidPhase != AVOID_NONE) {
    if (!reached(now, avoidPhaseUntil)) return;
    if (avoidPhase == AVOID_REVERSE) {
      avoidPhase = AVOID_TURN;
      avoidPhaseUntil = now + 350;
      setMove(turnRightNext ? MV_RIGHT : MV_LEFT);
      turnRightNext = !turnRightNext;
    } else {
      avoidPhase = AVOID_NONE;
      setMove(MV_STOP);
    }
    return;
  }

  if (obstacleCm <= 0 || obstacleCm < OBSTACLE_DISTANCE_CM) {
    avoidPhase = AVOID_REVERSE;
    avoidPhaseUntil = now + 250;
    setMove(MV_BACKWARD);
  } else {
    setMove(MV_FORWARD);
  }
}

static bool getPosition(double& lat, double& lng) {
  if (gps.location.isValid() && gps.location.age() < 5000) {
    lat = gps.location.lat();
    lng = gps.location.lng();
    return true;
  }
#if FALLBACK_POSITION_ENABLED
  lat = FALLBACK_LAT;
  lng = FALLBACK_LNG;
  return true;
#else
  return false;
#endif
}

static void sioEmit(const char* event, const String& jsonPayload) {
  if (!socketConnected) return;
  String packet = "42[\"";
  packet += event;
  packet += "\",";
  packet += jsonPayload;
  packet += "]";
  ws.sendTXT(packet);
}

static void sendMissionAck(const char* id, const char* status, const char* message = nullptr) {
  JsonDocument doc;
  doc["command_id"] = id;
  doc["robot_id"] = ROBOT_ID;
  doc["status"] = status;
  if (message) doc["message"] = message;
  String payload;
  serializeJson(doc, payload);
  sioEmit("robot:mission:ack", payload);
}

static void sendTelemetry() {
  if (!socketConnected) return;
  double lat = 0, lng = 0;
  const bool havePosition = getPosition(lat, lng);
  const bool fire = fireDetected();

  JsonDocument doc;
  doc["robot_id"] = ROBOT_ID;
  JsonObject sensors = doc["sensors"].to<JsonObject>();
  sensors["left"] = leftFire() ? 0 : 4095;
  sensors["front"] = frontFire() ? 0 : 4095;
  sensors["right"] = rightFire() ? 0 : 4095;
  if (havePosition) {
    doc["lat"] = serialized(String(lat, 6));
    doc["lng"] = serialized(String(lng, 6));
  } else {
    doc["lat"] = nullptr;
    doc["lng"] = nullptr;
  }
  doc["pump"] = pumpOn;
  doc["mode"] = mode == MODE_AUTO ? "AUTOPILOT" : "MANUAL";
  doc["movement"] = moveName(movement);
  doc["fire_detected"] = fire;
  if (fire && havePosition) {
    doc["fire_lat"] = serialized(String(lat, 6));
    doc["fire_lng"] = serialized(String(lng, 6));
  } else {
    doc["fire_lat"] = nullptr;
    doc["fire_lng"] = nullptr;
  }
  doc["obstacle_cm"] = obstacleCm;
  doc["status"] = pumpOn ? "extinguishing"
                : mode == MODE_AUTO ? (movement == MV_STOP ? "idle" : "navigating")
                                    : "manual";

  String payload;
  serializeJson(doc, payload);
  sioEmit("telemetry:report", payload);
}

static void handleCommand(JsonObjectConst data) {
  const char* command = data["command"] | "";
  const unsigned long lease = data["leaseMs"] | movementLeaseMs;
  if (!strcmp(command, "FORWARD") || !strcmp(command, "BACKWARD") ||
      !strcmp(command, "LEFT") || !strcmp(command, "RIGHT")) {
    if (mode != MODE_MANUAL) return;
    if (!strcmp(command, "FORWARD")) setMove(MV_FORWARD);
    else if (!strcmp(command, "BACKWARD")) setMove(MV_BACKWARD);
    else if (!strcmp(command, "LEFT")) setMove(MV_LEFT);
    else setMove(MV_RIGHT);
    moveLeaseUntil = millis() + constrain(lease, 200UL, 1500UL);
  } else if (!strcmp(command, "STOP")) {
    setMove(MV_STOP);
    manualPumpRequested = false;
    pumpMissionId = "";
    setPump(false);
  } else if (!strcmp(command, "PUMP_ON")) {
    if (mode == MODE_MANUAL && fireDetected()) manualPumpRequested = true;
  } else if (!strcmp(command, "PUMP_OFF")) {
    manualPumpRequested = false;
    pumpMissionId = "";
    setPump(false);
  } else if (!strcmp(command, "AUTOPILOT_ON")) {
    setMode(MODE_AUTO);
  } else if (!strcmp(command, "MANUAL")) {
    setMode(MODE_MANUAL);
  }
}

static void handleMission(JsonObjectConst data) {
  const char* id = data["command_id"] | "";
  const char* action = data["action"] | "";
  if (!id[0]) return;

  if (!strcmp(action, "stop")) {
    setMode(MODE_MANUAL);
    sendMissionAck(id, "completed");
  } else if (!strcmp(action, "stop_pump")) {
    manualPumpRequested = false;
    pumpMissionId = "";
    setPump(false);
    sendMissionAck(id, "completed");
  } else if (!strcmp(action, "start_pump")) {
    if (!fireDetected()) {
      sendMissionAck(id, "rejected", "No flame is currently detected.");
    } else if (mode != MODE_MANUAL) {
      sendMissionAck(id, "rejected", "Switch to Manual mode before using the pump.");
    } else {
      manualPumpRequested = true;
      pumpMissionId = id;
      lastFireSeenAt = millis();
      sendMissionAck(id, "accepted");
    }
  } else {
    sendMissionAck(id, "rejected", "Waypoint navigation is unsupported; no compass is wired.");
  }
}

static void handleSocketEvent(const char* payload) {
  JsonDocument doc;
  if (deserializeJson(doc, payload) || !doc.is<JsonArray>() || doc.size() < 2) return;
  const char* event = doc[0] | "";
  if (!strcmp(event, "robot:ready")) {
    movementLeaseMs = doc[1]["movementLeaseMs"] | 750;
    Serial.println(F("Control server ready; device authenticated."));
  } else if (!strcmp(event, "robot:command")) {
    handleCommand(doc[1].as<JsonObjectConst>());
  } else if (!strcmp(event, "robot:mission")) {
    handleMission(doc[1].as<JsonObjectConst>());
  } else if (!strcmp(event, "telemetry:error")) {
    Serial.print(F("Telemetry rejected by server: "));
    Serial.println(doc[1]["message"] | "invalid telemetry");
  }
}

static void handleEnginePacket(const String& packet) {
  if (packet.length() == 0) return;
  if (packet[0] == '0') {
    String auth = "40{\"token\":\"";
    auth += DEVICE_TOKEN;
    auth += "\",\"robotId\":\"";
    auth += ROBOT_ID;
    auth += "\"}";
    ws.sendTXT(auth);
  } else if (packet[0] == '2') {
    ws.sendTXT("3");
  } else if (packet.startsWith("40")) {
    socketConnected = true;
    Serial.println(F("Authenticated with the control server."));
  } else if (packet.startsWith("44")) {
    socketConnected = false;
    stopOutputs();
    Serial.print("Server rejected device connection: ");
    Serial.println(packet);
  } else if (packet.startsWith("42")) {
    handleSocketEvent(packet.c_str() + 2);
  }
}

static void onWsEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      Serial.println(F("WebSocket connected; waiting for device authentication."));
      break;
    case WStype_DISCONNECTED:
      socketConnected = false;
      stopOutputs();
      Serial.println(F("WebSocket disconnected; outputs stopped, reconnecting."));
      break;
    case WStype_ERROR:
      Serial.println(F("WebSocket transport error:"));
      if (payload && length > 0) Serial.write(payload, length);
      Serial.println();
      break;
    case WStype_TEXT: {
      String packet;
      packet.reserve(length);
      for (size_t i = 0; i < length; ++i) packet += static_cast<char>(payload[i]);
      handleEnginePacket(packet);
      break;
    }
    default:
      break;
  }
}

static void logWifiStatus() {
  const wl_status_t status = WiFi.status();
  if (status == lastLoggedWifiStatus) return;
  lastLoggedWifiStatus = status;
  if (status == WL_CONNECTED) {
    Serial.print(F("Wi-Fi connected. IP: "));
    Serial.println(WiFi.localIP());
  } else {
    Serial.print(F("Wi-Fi status changed: "));
    Serial.println(static_cast<int>(status));
  }
}

void setup() {
  Serial.begin(115200);
  Serial.println(F("\nDirect ESP32 robot starting."));
  pinMode(PIN_MOTOR_ENA, OUTPUT);
  pinMode(PIN_MOTOR_IN1, OUTPUT);
  pinMode(PIN_MOTOR_IN2, OUTPUT);
  pinMode(PIN_MOTOR_IN3, OUTPUT);
  pinMode(PIN_MOTOR_IN4, OUTPUT);
  pinMode(PIN_MOTOR_ENB, OUTPUT);
  pinMode(PIN_PUMP_DRIVER, OUTPUT);
  pinMode(PIN_FLAME_LEFT, INPUT);
  pinMode(PIN_FLAME_FRONT, INPUT);
  pinMode(PIN_FLAME_RIGHT, INPUT);
  pinMode(PIN_ULTRASONIC_TRIG, OUTPUT);
  pinMode(PIN_ULTRASONIC_ECHO, INPUT);
  digitalWrite(PIN_PUMP_DRIVER, LOW);
  digitalWrite(PIN_ULTRASONIC_TRIG, LOW);
  setMove(MV_STOP);

  nozzle.setPeriodHertz(50);
  nozzle.attach(PIN_NOZZLE_SERVO, 500, 2400);
  nozzle.write(nozzleAngle);
  GpsSerial.begin(9600, SERIAL_8N1, PIN_GPS_RX, PIN_GPS_TX);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  const char* path = "/socket.io/?EIO=4&transport=websocket";
  Serial.print(F("Connecting to control server "));
  Serial.print(SERVER_HOST);
  Serial.print(':');
  Serial.print(SERVER_PORT);
  Serial.println(SERVER_USE_TLS ? F(" using TLS.") : F(" without TLS."));
#if SERVER_USE_TLS
  ws.beginSSL(SERVER_HOST, SERVER_PORT, path);
#else
  ws.begin(SERVER_HOST, SERVER_PORT, path);
#endif
  ws.onEvent(onWsEvent);
  ws.setReconnectInterval(3000);
  ws.enableHeartbeat(15000, 3000, 2);
}

void loop() {
  const unsigned long now = millis();
  ws.loop();
  logWifiStatus();
  while (GpsSerial.available()) gps.encode(static_cast<char>(GpsSerial.read()));

  if (WiFi.status() != WL_CONNECTED || !socketConnected) {
    if (movement != MV_STOP || pumpOn || manualPumpRequested || mode != MODE_MANUAL) {
      setMode(MODE_MANUAL);
    }
  }

  readUltrasonic(now);
  const bool fire = fireDetected();
  if (fire) lastFireSeenAt = now;

  if (mode == MODE_MANUAL && movement != MV_STOP && reached(now, moveLeaseUntil)) {
    setMove(MV_STOP);
  }
  if (mode == MODE_AUTO) runAutopilot(now, fire);

  const bool pumpRequested =
      fire && (mode == MODE_AUTO || (mode == MODE_MANUAL && manualPumpRequested));
  setPump(pumpRequested);
  if (pumpOn && now - pumpStartedAt >= PUMP_MAX_ON_MS) {
    pumpOn = false;
    pumpLockedUntil = now + PUMP_COOLDOWN_MS;
    digitalWrite(PIN_PUMP_DRIVER, LOW);
    manualPumpRequested = false;
    if (pumpMissionId.length() > 0) {
      sendMissionAck(pumpMissionId.c_str(), "completed", "Pump stopped at its run-time limit.");
      pumpMissionId = "";
    }
  }
  if (!fire && pumpMissionId.length() > 0 && now - lastFireSeenAt > 3000) {
    setPump(false);
    sendMissionAck(pumpMissionId.c_str(), "completed", "Fire no longer detected.");
    pumpMissionId = "";
    manualPumpRequested = false;
  }

  updateNozzle(now);
  if (now - lastTelemetryAt >= 500) {
    lastTelemetryAt = now;
    sendTelemetry();
  }
}
