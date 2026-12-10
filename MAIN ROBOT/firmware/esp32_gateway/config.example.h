#pragma once

// Copy to config.h and use the same credentials configured on the control server.
#define WIFI_SSID "your-2.4GHz-wifi"
#define WIFI_PASSWORD "your-wifi-password"

#define SERVER_HOST "your-control-server.example.com"
#define SERVER_PORT 443
#define SERVER_USE_TLS 1

// WhatsApp alerts are sent by the control server; never put API credentials here.
#define ROBOT_ID "robot-1"
#define DEVICE_TOKEN "paste-the-matching-device-token-here"

// Direct ESP32 wiring from the supplied pin list.
#define PIN_MOTOR_ENA 15
#define PIN_MOTOR_IN1 2
#define PIN_MOTOR_IN2 4
#define PIN_MOTOR_IN3 18
#define PIN_MOTOR_IN4 19
#define PIN_MOTOR_ENB 5

#define PIN_FLAME_LEFT 13
#define PIN_FLAME_FRONT 14
#define PIN_FLAME_RIGHT 34
#define FLAME_ACTIVE_LOW 1

#define PIN_ULTRASONIC_ECHO 26
#define PIN_ULTRASONIC_TRIG 27

#define PIN_PUMP_DRIVER 23
#define PIN_NOZZLE_SERVO 12

#define PIN_GPS_RX 16
#define PIN_GPS_TX 17

// Tune these to your sensors, chassis, and nozzle. A zero ultrasonic reading
// is treated as an obstacle (fail-safe stop/turn rather than driving blind).
#define OBSTACLE_DISTANCE_CM 25
#define PUMP_MAX_ON_MS 30000UL
#define PUMP_COOLDOWN_MS 5000UL

// Keep disabled unless you explicitly want a known, fixed map location when
// GPS has no fix. A fallback is not the robot's real position.
#define FALLBACK_POSITION_ENABLED 0
#define FALLBACK_LAT 22.3569
#define FALLBACK_LNG 91.7832
