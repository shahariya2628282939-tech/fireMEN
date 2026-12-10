# Direct ESP32 robot firmware

This sketch is for an ESP32 wired directly to the L298N, three digital flame
sensors, HC-SR04, TIP122 pump driver, nozzle servo, and GPS module. It speaks
the same authenticated Socket.IO device protocol as the dashboard and the
UNO-based ESP32 UART gateway.

## Upload

1. Install the Arduino libraries listed at the top of `esp32_direct.ino`.
   For `WebSocketsClient.h`, use **WebSockets** by **Markus Sattler
   (Links2004)**, version 2.4 or newer. Do not use **ArduinoWebSockets** by
   Gil Maimon; it uses a different header/API and will not satisfy this
   sketch. In Arduino IDE 2.x, open **Library Manager**, search
   `WebSockets`, remove the wrong ArduinoWebSockets package, install
   **WebSockets**, then restart Arduino IDE.
2. From `MAIN ROBOT`, run `npm run robot:setup:direct`. Enter the 2.4 GHz
   Wi-Fi details, Robot ID, and the same device API key/token configured for
   that Robot ID in the control server's `DEVICE_TOKENS_JSON`. This creates
   the private `config.h`. The dashboard login token is a different secret.
   Never publish the device token in the website or commit `config.h`.
   The public HTTPS setup prompt defaults to
   `https://firefighter-xx3d.onrender.com`.
   The generated file is required: compiling without it produces
   `config.h: No such file or directory`. A Google Maps API key or dashboard
   login token cannot authenticate the robot.
3. Open `esp32_direct.ino` in Arduino IDE, choose **ESP32 Dev Module**, select
   the correct USB port, and upload it. Open Serial Monitor at **115200 baud**:
   `Wi-Fi connected` confirms network access, and
   `Authenticated with the control server` confirms the robot credentials.
   The same direct-wiring sketch is also available in
   `firmware/esp32_gateway`; use `npm run robot:setup:gateway` to configure
   that copy. The separate UNO-based robot remains in `firmware/esp32_uno_gateway`.
4. On power-up, the ESP32 joins Wi-Fi and authenticates with the control
   server automatically; it retries after network/server interruptions. If
   Serial Monitor reports a WebSocket/authentication error, verify the server
   URL, TLS setting, Robot ID, and matching `DEVICE_TOKENS_JSON` token. Run
   `npm run doctor` from `MAIN ROBOT` to check the generated config and token.
   For a server running on this computer, start it with `npm run demo:real`;
   this enables LAN access and prints the IP address and port for the ESP32.
   A server bound to `127.0.0.1` cannot be reached by the robot.
   Select the matching Robot ID under **Real robot** in the dashboard to view
   it. Confirm the dashboard receives live telemetry before enabling motors.
   The initial mode is Manual; Autopilot mode drives forward, turns away from
   close/unknown ultrasonic readings, and stops to spray when a flame input is
   active. It is obstacle avoidance, not GPS waypoint navigation.

   The direct firmware supports manual movement, STOP, Manual/Autopilot mode,
   sensor/pump monitoring, and telemetry over the website's Socket.IO connection.
   Fire telemetry is also used by the control server to send optional WhatsApp
   alerts; configure Meta WhatsApp Cloud API on the server as described in
   [`../../DEPLOYMENT.md`](../../DEPLOYMENT.md). No WhatsApp token belongs in
   this ESP32 firmware.
   It does **not** implement `goto_waypoint` or `return_home`: the listed hardware
   has no compass or wheel encoders for dependable heading/odometry. The website's
   3D map and movement animation need a valid GPS fix and a Google Maps JavaScript
   API key with Maps 3D access/billing enabled. The map can display/animate
   reported GPS movement; it cannot add navigation capability to the robot.

   For a deployed server, generate a private key with `npm run secrets`, put the
   `robot-1` token in the server's `DEVICE_TOKENS_JSON`, and provide that exact
   token to `npm run robot:setup:direct`. The key is intentionally not fetched
   from the public website: exposing a device credential in browser code would
   allow anyone who can inspect the site to control that robot.

## Pin assignments

| Function | ESP32 GPIO |
| --- | ---: |
| L298N ENA, IN1, IN2, IN3, IN4, ENB | 15, 2, 4, 18, 19, 5 |
| Left, front/mid, right flame DO | 13, 14, 34 |
| HC-SR04 Echo, Trig | 26, 27 |
| TIP122 pump-driver base | 23 |
| Servo signal | 12 |
| GPS module TX -> ESP32 RX2; GPS RX <- ESP32 TX2 | 16, 17 |

Flame sensor modules commonly assert DO low when flame is detected; change
`FLAME_ACTIVE_LOW` if your modules behave oppositely. The digital sensors
report flame presence, not a calibrated distance or analog strength.

## Electrical safety before power-up

- ESP32 GPIOs are **not 5 V tolerant**. Put a resistor divider/level shifter
  between HC-SR04 Echo and GPIO26, and between any 5 V flame-sensor DO and its
  ESP32 input. GPIO34 is input-only and has no internal pull-up.
- Drive the pump only through the TIP122 (not from an ESP32 pin): emitter to
  common ground, collector to pump negative, pump positive to the separate
  6 V supply, and a flyback diode across the pump (cathode to +6 V). Use a
  base resistor and a base-to-emitter pull-down.
- Keep grounds common, but keep the pump/motor current out of breadboard logic
  rails. Use supplies/regulators rated for the actual motor, pump, servo, and
  ESP32 current. Do not assume the L298N 5 V regulator can power all of them.
- GPIO2, GPIO5, GPIO12, and GPIO15 are ESP32 boot-strapping pins used by this
  pin map. In particular, do not allow the L298N enables to turn the motors on
  during boot. If the board fails to boot or outputs twitch, move these signals
  to suitable non-strapping GPIOs and update `config.h`; test with the wheels
  raised. A hardware pull-down on driver-enable inputs can help keep motors
  disabled during reset, but check its effect on the selected boot pins first.
- Set `FALLBACK_POSITION_ENABLED` only for testing at a known fixed map point;
  it is not a GPS fix. Without a real GPS fix, map position and the dashboard's
  location-validated manual pump mission are unavailable. Local autopilot
  spraying still depends on the flame sensors.
- Test with wheels raised, pump disconnected, and a current-limited supply
  first. No sketch can guarantee operation before the exact wiring, sensor
  polarity/thresholds, motor direction, and power system have been measured.
