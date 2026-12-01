# Connect the real robot

The dashboard does not start the ESP32 connection. The ESP32 initiates and
retries its Socket.IO connection to the control server; the **Real robot**
button selects its Robot ID and watches for telemetry.
The `npm run demo` launcher starts only the dashboard and server; the dashboard
simulator starts when its **Simulator** button is clicked. Use
`npm run demo:sim` only when you explicitly want the separate Python simulator.

## Configure Codespaces

1. In `ss/.env`, configure the persistent server and the real robot's matching
   credentials. Generate independent, random tokens with at least 32
   characters, and keep them private:

   ```dotenv
   HOST=0.0.0.0
   PORT=4100
   DASHBOARD_TOKEN=<private-dashboard-token>
   DEVICE_TOKENS_JSON={"robot-1":"<private-device-token>"}
   NEXT_PUBLIC_REAL_ROBOT_ID=robot-1
   NEXT_PUBLIC_CONTROL_SERVER_URL=https://<codespace-name>-4100.app.github.dev
   CORS_ORIGIN=https://<codespace-name>-3000.app.github.dev
   ```

   Keep the simulator's token in the map too if you use it. Replace the
   Codespaces name in both URLs with the current forwarded host; `CORS_ORIGIN`
   must be the dashboard's exact origin.

2. Start the dashboard and server with `npm run dev`. In the Codespaces
   **Ports** tab, make port **4100** visible to **Public**. Make port 3000
   public as well if you need to open the dashboard in another browser. The
   ESP32 must use the current forwarded URL:

   ```text
   HTTPS base:     https://<codespace-name>-4100.app.github.dev
   Socket.IO path: /socket.io/?EIO=4&transport=websocket
   ESP32 protocol: wss://<codespace-name>-4100.app.github.dev:443/socket.io/?EIO=4&transport=websocket
   Curl test path: https://<codespace-name>-4100.app.github.dev/api/telemetry
   ```

   A Codespace restart can change the forwarded host; update the firmware's
   `SERVER_HOST` whenever that happens. Do not use `localhost` or plain `ws://`
   from the ESP32 for this public HTTPS endpoint.

3. Copy `firmware/esp32_gateway/config.example.h` to `config.h` (do not commit
   `config.h`) and set the Wi-Fi credentials, `SERVER_HOST` to the host only
   (no scheme or path), `SERVER_PORT` to `443`, `SERVER_USE_TLS` to `1`,
   `ROBOT_ID` to the exact ID in `DEVICE_TOKENS_JSON`, and `DEVICE_TOKEN` to
   that ID's matching token. The ESP32 gateway uses TLS WebSocket on port 443
   and reconnects every 3 seconds. Use `firmware/esp32_gateway/esp32_gateway.ino`
   for the actual UNO/GPS/pump hardware. The standalone
   `firmware/esp32_telemetry_example/esp32_telemetry_example.ino` is a
   transport-only sketch.

The server accepts the existing device telemetry contract: `robot_id`,
`sensors` (`right`, `front`, `left`, each 0–4095), `lat`/`lng` (or `null` for
both when GPS has no fix), `pump`, `mode`, `fire_detected`, `fire_lat` /
`fire_lng` (both `null` when not reporting a fire), and an optional UTC ISO
8601 `timestamp`. The ESP32 should send a telemetry/heartbeat packet every
1–2 seconds; the complete gateway sends every 250 ms. The dashboard considers
the robot online only while telemetry is no more than 5 seconds old.

## Test without hardware

This authenticated HTTP endpoint accepts one packet using the same device
token and telemetry parser as the Socket.IO gateway. The test packet is shown
online for 5 seconds, then goes offline unless another packet arrives:

```sh
ROBOT_URL='https://<codespace-name>-4100.app.github.dev'
ROBOT_ID='robot-1'
read -r -s -p 'Device token: ' DEVICE_TOKEN; printf '\n'
curl --fail-with-body --show-error --silent \
  -X POST "$ROBOT_URL/api/telemetry" \
  -H "Authorization: Bearer $DEVICE_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "{\"robot_id\":\"$ROBOT_ID\",\"sensors\":{\"right\":4095,\"front\":4095,\"left\":4095},\"lat\":22.3569,\"lng\":91.7832,\"pump\":false,\"mode\":\"MANUAL\",\"fire_detected\":false,\"fire_lat\":null,\"fire_lng\":null,\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\"}"
unset DEVICE_TOKEN
```

Click **Real robot** before sending the packet. Its Robot ID field must match
`ROBOT_ID`; a successful response is `202` and includes `"ok":true`.
