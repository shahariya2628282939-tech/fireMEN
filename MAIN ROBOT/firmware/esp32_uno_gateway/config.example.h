// Copy this file to "config.h" (same folder) and fill in your own values.
// NEVER commit config.h — it contains your Wi-Fi password and the robot token.
#pragma once

// ---- Wi-Fi (the ESP32 only supports 2.4 GHz networks) ----
#define WIFI_SSID     "your-wifi-name"
#define WIFI_PASSWORD "your-wifi-password"

// ---- Control server (Render) ----
// Host only, no "https://" and no trailing slash.
#define SERVER_HOST    "your-app.onrender.com"
#define SERVER_PORT    443
#define SERVER_USE_TLS 1      // 1 for Render (https/wss). 0 only for a local http test server

// ---- Robot identity: must match the server's DEVICE_TOKENS_JSON ----
#define ROBOT_ID     "robot-1"
#define DEVICE_TOKEN "paste-the-robot-1-token-here-at-least-32-chars"

// ---- UART link to the Arduino UNO (through the logic level converter) ----
#define UNO_RX_PIN 16   // ESP32 GPIO16 <- converter <- UNO D1 (TX)
#define UNO_TX_PIN 17   // ESP32 GPIO17 -> converter -> UNO D0 (RX)

// ---- GPS module (e.g. NEO-6M). Not in the original parts list: without it the
// ---- robot reports "no GPS fix" and the map cannot show its position.
#define GPS_ENABLED 1
#define GPS_RX_PIN  25  // GPS module TX -> ESP32 GPIO25

// ---- Indoor testing without GPS ----
// When 1 and there is no GPS fix, report the fixed point below instead.
// The map will then show the robot at that point, NOT its real position.
// This also lets the dashboard's pump button pass its "fire is nearby" check.
#define FALLBACK_POSITION_ENABLED 0
#define FALLBACK_LAT 22.3569
#define FALLBACK_LNG 91.7832
