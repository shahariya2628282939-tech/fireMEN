/*
 * Fire-fighting robot — ESP32 gateway (firmware v2)
 * ---------------------------------------------------------------------------
 * Role of this board: the "radio". It joins Wi-Fi, connects to the same
 * Socket.IO control server the simulator uses, and translates between
 *     website  <->  control server  <->  ESP32  <->  UART  <->  Arduino UNO
 * It does NOT make driving decisions; the UNO does (and has its own failsafes).
 *
 * It speaks the exact device contract of ss/server/src/index.ts:
 *   connect with auth {token, robotId}
 *   send    "telemetry:report"      (same fields the simulator sends)
 *   receive "robot:ready", "robot:command", "robot:mission", "robot:mission:heartbeat"
 *   send    "robot:mission:ack"
 *
 * Socket.IO is spoken by hand over a plain WebSocket (Engine.IO v4) so the auth
 * payload is guaranteed to be sent exactly the way the server expects:
 *   server -> 0{...}            open
 *   client -> 40{"token":..}    connect to the default namespace with auth
 *   server -> 40{"sid":..}      connected   (44{...} = refused, e.g. bad token)
 *   server -> 2 / client -> 3   ping / pong
 *   42["event",payload]         an event in either direction
 *
 * Libraries (Arduino Library Manager):
 *   - "WebSockets" by Markus Sattler (Links2004)  v2.4 or newer
 *   - "ArduinoJson" by Benoit Blanchon            v7.x
 *   - "TinyGPSPlus" by Mikal Hart                 (only if GPS_ENABLED = 1)
 * Board: "ESP32 Dev Module" (ESP32 DevKit V1), ESP32 Arduino core 2.x or 3.x.
 *
 * Copy config.example.h to config.h and edit it first.
 */

#include <WiFi.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include "config.h"

#if GPS_ENABLED
#include <TinyGPSPlus.h>
#endif

#define UnoSerial Serial2
static const uint8_t LED_PIN = 2;  // on-board LED: solid = linked to server, blinking = trying

// Same "flame seen" limits the UNO uses for searching (10-bit ADC, low = flame).
static const int RIGHT_SEARCH = 700;
static const int FRONT_SEARCH = 800;
static const int LEFT_SEARCH = 700;

WebSocketsClient ws;
#if GPS_ENABLED
HardwareSerial GpsSerial(1);
TinyGPSPlus gps;
#endif

struct UnoState {
  int r = 1023, f = 1023, l = 1023;
  bool pump = false;
  char mode = 'M';
  char move = 'S';
  unsigned long updatedAt = 0;
};
UnoState uno;

bool sioConnected = false;
unsigned long movementLeaseMs = 750;

String pumpMissionId;
unsigned long pumpMissionStartedAt = 0;
unsigned long lastFireSeenAt = 0;

unsigned long lastTelemetryAt = 0;
unsigned long lastLinkSyncAt = 0;
unsigned long lastHbAt = 0;
unsigned long lastLedAt = 0;
bool ledState = false;

char unoLine[64];
size_t unoLen = 0;

// ------------------------------- UNO link ----------------------------------
static void unoSend(const char* line) {
  UnoSerial.print(line);
  UnoSerial.print('\n');
}

static bool unoFresh() {
  return uno.updatedAt != 0 && millis() - uno.updatedAt < 2000;
}

static void parseUnoLine(const char* line) {
  int r, f, l, pump;
  char mode, move;
  if (sscanf(line, "T,%d,%d,%d,%d,%c,%c", &r, &f, &l, &pump, &mode, &move) != 6) return;
  if (r < 0 || r > 1023 || f < 0 || f > 1023 || l < 0 || l > 1023) return;
  uno.r = r;
  uno.f = f;
  uno.l = l;
  uno.pump = pump == 1;
  uno.mode = mode;
  uno.move = move;
  uno.updatedAt = millis();
}

static void readUno() {
  while (UnoSerial.available()) {
    char c = (char)UnoSerial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      unoLine[unoLen] = '\0';
      if (unoLen > 0) parseUnoLine(unoLine);
      unoLen = 0;
    } else if (unoLen < sizeof(unoLine) - 1) {
      unoLine[unoLen++] = c;
    } else {
      unoLen = 0;
    }
  }
}

// ------------------------------ Socket.IO out ------------------------------
static void sioEmit(const char* event, const String& jsonPayload) {
  if (!sioConnected) return;
  String msg = "42[\"";
  msg += event;
  msg += "\",";
  msg += jsonPayload;
  msg += "]";
  ws.sendTXT(msg);
}

static void sendMissionAck(const char* id, const char* status, const char* message = nullptr) {
  JsonDocument d;
  d["command_id"] = id;
  d["robot_id"] = ROBOT_ID;
  d["status"] = status;
  if (message) d["message"] = message;
  String out;
  serializeJson(d, out);
  sioEmit("robot:mission:ack", out);
}

// ------------------------------- Position ----------------------------------
static bool getPosition(double& lat, double& lng) {
#if GPS_ENABLED
  if (gps.location.isValid() && gps.location.age() < 5000) {
    lat = gps.location.lat();
    lng = gps.location.lng();
    return true;
  }
#endif
#if FALLBACK_POSITION_ENABLED
  lat = FALLBACK_LAT;
  lng = FALLBACK_LNG;
  return true;
#else
  return false;
#endif
}

static bool fireSeen() {
  return uno.r <= RIGHT_SEARCH || uno.f <= FRONT_SEARCH || uno.l <= LEFT_SEARCH;
}

static const char* moveName(char c) {
  switch (c) {
    case 'F': return "FORWARD";
    case 'B': return "BACKWARD";
    case 'L': return "LEFT";
    case 'R': return "RIGHT";
    default: return "STOP";
  }
}

static int scaleAdc(int v) {
  return (int)(((long)v * 4095L + 511L) / 1023L);  // 10-bit -> 12-bit, same scale as the simulator
}

static void sendTelemetry() {
  if (!sioConnected || !unoFresh()) return;

  double lat = 0, lng = 0;
  bool haveFix = getPosition(lat, lng);
  bool fire = fireSeen();

  JsonDocument d;
  d["robot_id"] = ROBOT_ID;
  JsonObject s = d["sensors"].to<JsonObject>();
  s["right"] = scaleAdc(uno.r);
  s["front"] = scaleAdc(uno.f);
  s["left"] = scaleAdc(uno.l);
  if (haveFix) {
    d["lat"] = serialized(String(lat, 6));
    d["lng"] = serialized(String(lng, 6));
  } else {
    d["lat"] = nullptr;
    d["lng"] = nullptr;
  }
  d["pump"] = uno.pump;
  d["mode"] = uno.mode == 'A' ? "AUTOPILOT" : "MANUAL";
  d["movement"] = moveName(uno.move);
  d["fire_detected"] = fire;
  // A flame sensor only sees a short distance, so the fire is reported at the
  // robot's own position. Without a position the fire location stays null.
  if (fire && haveFix) {
    d["fire_lat"] = serialized(String(lat, 6));
    d["fire_lng"] = serialized(String(lng, 6));
  } else {
    d["fire_lat"] = nullptr;
    d["fire_lng"] = nullptr;
  }
  d["status"] = uno.pump ? "extinguishing"
                : uno.mode == 'A' ? (uno.move == 'S' ? "idle" : "navigating")
                                  : "manual";

  String out;
  serializeJson(d, out);
  sioEmit("telemetry:report", out);
}

// ----------------------------- Server -> robot -----------------------------
static void handleRobotCommand(JsonVariant data) {
  const char* command = data["command"] | "";
  unsigned long lease = data["leaseMs"] | movementLeaseMs;
  char line[40];

  if (!strcmp(command, "FORWARD") || !strcmp(command, "BACKWARD") ||
      !strcmp(command, "LEFT") || !strcmp(command, "RIGHT")) {
    snprintf(line, sizeof(line), "CMD,%s,%lu", command, lease);
    unoSend(line);
  } else if (!strcmp(command, "STOP")) {
    unoSend("CMD,STOP");
  } else if (!strcmp(command, "PUMP_ON")) {
    unoSend("PUMP,1");
  } else if (!strcmp(command, "PUMP_OFF")) {
    unoSend("PUMP,0");
  } else if (!strcmp(command, "AUTOPILOT_ON")) {
    unoSend("MODE,AUTO");
  } else if (!strcmp(command, "MANUAL")) {
    unoSend("MODE,MANUAL");
  }
}

static void handleRobotMission(JsonVariant m) {
  const char* id = m["command_id"] | "";
  const char* action = m["action"] | "";
  if (!id[0]) return;

  if (!strcmp(action, "stop")) {
    unoSend("CMD,STOP");
    unoSend("PUMP,0");
    unoSend("MODE,MANUAL");
    pumpMissionId = "";
    sendMissionAck(id, "completed");
  } else if (!strcmp(action, "stop_pump")) {
    unoSend("PUMP,0");
    pumpMissionId = "";
    sendMissionAck(id, "completed");
  } else if (!strcmp(action, "start_pump")) {
    if (!unoFresh()) {
      sendMissionAck(id, "rejected", "The robot controller (UNO) is not responding.");
      return;
    }
    if (uno.mode == 'A') {  // same rule as the simulator
      sendMissionAck(id, "rejected", "Switch to Manual mode before using the pump.");
      return;
    }
    unoSend("PUMP,1");
    pumpMissionId = id;
    pumpMissionStartedAt = millis();
    lastFireSeenAt = millis();
    sendMissionAck(id, "accepted");
  } else {
    // goto_waypoint / return_home need a heading source (compass) that this
    // build does not have. Say so clearly instead of pretending.
    sendMissionAck(id, "rejected",
                   "Waypoint navigation is not supported by this robot build (no compass). Use manual or autopilot.");
  }
}

static void handleSioEvent(const char* json) {
  JsonDocument doc;
  if (deserializeJson(doc, json)) return;
  const char* event = doc[0] | "";

  if (!strcmp(event, "robot:ready")) {
    movementLeaseMs = doc[1]["movementLeaseMs"] | 750;
    Serial.println(F("Server ready."));
  } else if (!strcmp(event, "robot:command")) {
    handleRobotCommand(doc[1]);
  } else if (!strcmp(event, "robot:mission")) {
    handleRobotMission(doc[1]);
  } else if (!strcmp(event, "telemetry:error")) {
    Serial.print(F("Server rejected telemetry: "));
    Serial.println(doc[1]["message"] | "?");
  }
  // "robot:mission:heartbeat" needs no action here.
}

static void handleEnginePacket(const char* p, size_t length) {
  if (length < 1) return;
  switch (p[0]) {
    case '0': {  // Engine.IO open -> join the default namespace with auth
      String auth = "40{\"token\":\"";
      auth += DEVICE_TOKEN;
      auth += "\",\"robotId\":\"";
      auth += ROBOT_ID;
      auth += "\"}";
      ws.sendTXT(auth);
      break;
    }
    case '2':
      ws.sendTXT("3");  // pong
      break;
    case '4':
      if (length < 2) return;
      if (p[1] == '0') {
        sioConnected = true;
        Serial.println(F("Authenticated with the control server."));
        unoSend("LINK,1");
      } else if (p[1] == '4') {
        sioConnected = false;
        Serial.print(F("Server refused the connection: "));
        Serial.println(p + 2);
        ws.disconnect();  // the library reconnects after its reconnect interval
      } else if (p[1] == '1') {
        sioConnected = false;
        unoSend("LINK,0");
      } else if (p[1] == '2') {
        handleSioEvent(p + 2);
      }
      break;
    default:
      break;
  }
}

static void onWsEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      Serial.println(F("WebSocket open."));
      break;
    case WStype_DISCONNECTED:
      if (sioConnected) Serial.println(F("WebSocket closed."));
      sioConnected = false;
      pumpMissionId = "";
      unoSend("LINK,0");
      break;
    case WStype_TEXT:
      handleEnginePacket((const char*)payload, length);
      break;
    default:
      break;
  }
}

// --------------------------------- Loop ------------------------------------
static void checkPumpMission(unsigned long now) {
  if (pumpMissionId.length() == 0 || !unoFresh()) return;
  if (fireSeen()) lastFireSeenAt = now;

  if (now - lastFireSeenAt > 3000) {
    unoSend("PUMP,0");
    sendMissionAck(pumpMissionId.c_str(), "completed", "Fire no longer detected.");
    pumpMissionId = "";
  } else if (!uno.pump && now - pumpMissionStartedAt > 2500) {
    sendMissionAck(pumpMissionId.c_str(), "completed", "Pump stopped (limit or cool-down).");
    pumpMissionId = "";
  }
}

static void updateLed(unsigned long now) {
  if (sioConnected) {
    digitalWrite(LED_PIN, HIGH);
  } else if (now - lastLedAt > 300) {
    lastLedAt = now;
    ledState = !ledState;
    digitalWrite(LED_PIN, ledState);
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);

  UnoSerial.begin(9600, SERIAL_8N1, UNO_RX_PIN, UNO_TX_PIN);
#if GPS_ENABLED
  GpsSerial.begin(9600, SERIAL_8N1, GPS_RX_PIN, -1);
#endif

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print(F("Connecting to Wi-Fi"));
  unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 20000) {
    delay(250);
    Serial.print('.');
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print(F("Wi-Fi OK, IP "));
    Serial.println(WiFi.localIP());
  } else {
    Serial.println(F("Wi-Fi not connected yet; will keep retrying."));
  }

  const char* path = "/socket.io/?EIO=4&transport=websocket";
#if SERVER_USE_TLS
  ws.beginSSL(SERVER_HOST, SERVER_PORT, path);
#else
  ws.begin(SERVER_HOST, SERVER_PORT, path);
#endif
  ws.onEvent(onWsEvent);
  ws.setReconnectInterval(3000);
  ws.enableHeartbeat(15000, 3000, 2);  // detect a silently dead connection
}

void loop() {
  unsigned long now = millis();

  ws.loop();
  readUno();
#if GPS_ENABLED
  while (GpsSerial.available()) gps.encode((char)GpsSerial.read());
#endif

  // Keep the UNO's link watchdog fed and tell it whether the website is reachable.
  if (now - lastHbAt >= 500) {
    lastHbAt = now;
    unoSend("HB");
  }
  if (now - lastLinkSyncAt >= 1000) {
    lastLinkSyncAt = now;
    bool up = sioConnected && WiFi.status() == WL_CONNECTED;
    unoSend(up ? "LINK,1" : "LINK,0");
  }

  if (WiFi.status() != WL_CONNECTED && sioConnected) {
    sioConnected = false;  // do not wait for the heartbeat to notice
    unoSend("LINK,0");
  }

  if (now - lastTelemetryAt >= 250) {
    lastTelemetryAt = now;
    sendTelemetry();
  }
  checkPumpMission(now);
  updateLed(now);
}
