/*
 * Minimal ESP32-to-control-server transport check.
 * For the UNO/GPS/pump UART gateway, use ../esp32_uno_gateway/esp32_uno_gateway.ino.
 * Install "WebSockets" by Markus Sattler.
 */
#include <WiFi.h>
#include <WebSocketsClient.h>

const char* WIFI_SSID = "your-2.4GHz-wifi";
const char* WIFI_PASSWORD = "your-wifi-password";
const char* SERVER_HOST = "your-codespace-4100.app.github.dev";
const char* ROBOT_ID = "robot-1";
const char* DEVICE_TOKEN = "replace-with-the-matching-device-token";
const uint16_t SERVER_PORT = 443;

WebSocketsClient ws;
bool socketIoConnected = false;
unsigned long lastTelemetryAt = 0;

void sendTelemetry() {
  if (!socketIoConnected) return;
  const String packet =
      "42[\"telemetry:report\",{\"robot_id\":\"" + String(ROBOT_ID) +
      "\",\"sensors\":{\"right\":4095,\"front\":4095,\"left\":4095},"
      "\"lat\":22.3569,\"lng\":91.7832,\"pump\":false,\"mode\":\"MANUAL\","
      "\"fire_detected\":false,\"fire_lat\":null,\"fire_lng\":null,"
      "\"status\":\"manual\"}]";
  ws.sendTXT(packet);
}

void onWebSocketEvent(WStype_t type, uint8_t* payload, size_t length) {
  if (type == WStype_DISCONNECTED) {
    socketIoConnected = false;
    Serial.println("[robot] WebSocket closed");
    return;
  }
  if (type != WStype_TEXT) return;

  const String message(reinterpret_cast<char*>(payload), length);
  if (message.startsWith("0")) {
    const String auth =
        "40{\"token\":\"" + String(DEVICE_TOKEN) +
        "\",\"robotId\":\"" + String(ROBOT_ID) + "\"}";
    ws.sendTXT(auth);
  } else if (message == "2") {
    ws.sendTXT("3");
  } else if (message.startsWith("40")) {
    socketIoConnected = true;
    Serial.println("[robot] Authenticated; sending telemetry every 1.5s");
    sendTelemetry();
  } else if (message.startsWith("44")) {
    socketIoConnected = false;
    Serial.print("[robot] Server rejected connection: ");
    Serial.println(message);
  }
}

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();

  ws.beginSSL(
      SERVER_HOST,
      SERVER_PORT,
      "/socket.io/?EIO=4&transport=websocket");
  ws.onEvent(onWebSocketEvent);
  ws.setReconnectInterval(3000);
  ws.enableHeartbeat(15000, 3000, 2);
}

void loop() {
  ws.loop();
  const unsigned long now = millis();
  if (now - lastTelemetryAt >= 1500) {
    lastTelemetryAt = now;
    sendTelemetry();
  }
}
