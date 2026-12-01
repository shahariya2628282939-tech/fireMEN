# Render deployment

This project uses two Render web services: a static-export dashboard and a
persistent Node.js Socket.IO control server. The server owns robot sessions and
control leases; it must not be deployed as a short-lived serverless function.

## Deploy with the Blueprint

1. Push the repository to GitHub. Keep local `.env` and
   `firmware/esp32_gateway/config.h` files out of the commit.
2. In Render, choose **New → Blueprint**, select the GitHub repository, and
   apply the root `render.yaml`. It creates `fire-robot-control-server` and
   `fire-robot-dashboard`.
3. Open the control-server service's **Environment** page and set:
   - `DASHBOARD_TOKEN`: a fresh random dashboard sign-in token.
   - `DEVICE_TOKENS_JSON`: a JSON object mapping each Robot ID to its own
     private token, for example `{"robot-1":"<fresh-device-token>"}`.
   - `ALLOWED_ORIGINS`: the exact dashboard origin, including `https://`.
     The Blueprint defaults to `https://fire-robot-dashboard.onrender.com`.
   Keep both tokens private; never add them to `NEXT_PUBLIC_*` variables.
4. Wait for both services to finish deploying. The dashboard URL is
   `https://fire-robot-dashboard.onrender.com`; the control server URL is
   `https://fire-robot-control-server.onrender.com`. Replace these with your
   Render custom domains in both services' environment settings if configured.
   If you use custom domains, update `ALLOWED_ORIGINS` to the dashboard's exact
   origin and update `NEXT_PUBLIC_CONTROL_SERVER_URL` to the control-server
   URL, then redeploy both services.
5. Sign in with `DASHBOARD_TOKEN`. Select **Simulator**, then **ADD** to run a
   browser-controlled simulator. The free tier may sleep while idle; the
   dashboard reconnects with exponential backoff and the ESP32 reconnects
   automatically after the service wakes.

Generate replacement tokens locally with:

```sh
node ss/scripts/gen-secrets.mjs
```

The script prints secrets to the terminal. Store them only in Render's
Environment settings and in the private firmware configuration. After rotating
them, restart/redeploy the control server and update the device configuration.

## Connect the ESP32

1. Use a **2.4 GHz Wi-Fi** network; the ESP32 does not support 5 GHz.
2. From the project directory, run `cd ss && npm run robot:setup`. Choose the
   Render option and enter the control-server hostname and the current
   `robot-1` device token from `DEVICE_TOKENS_JSON`. The setup script creates
   the ignored `firmware/esp32_gateway/config.h`.
3. Confirm the generated config has `SERVER_HOST` set to the hostname only
   (no scheme or path), `SERVER_PORT` set to `443`, and `SERVER_USE_TLS` set to
   `1`. It must also have `ROBOT_ID` set to `robot-1` and the matching
   `DEVICE_TOKEN`. Never commit this private config.
4. Open `ss/firmware/esp32_gateway/esp32_gateway.ino` in Arduino IDE, select
   the ESP32 board, and upload the firmware.
5. Open Serial Monitor at 115200 baud. Wait for
   `Authenticated with the control server`.
6. In the dashboard select **Real robot**, enter `robot-1`, and press **ADD**.
   The selected Robot ID and last telemetry update when the ESP32 reports.

HTTPS on Render is terminated by the platform. The firmware connects over
`wss://<SERVER_HOST>:443`; do not use `ws://` or add `https://` to `SERVER_HOST`.

## Environment variables

| Variable | Service | Purpose |
| --- | --- | --- |
| `DASHBOARD_TOKEN` | Control server | Private dashboard sign-in token (32+ characters). |
| `DEVICE_TOKENS_JSON` | Control server | Private JSON map of Robot IDs to unique device tokens (32+ characters each). |
| `DEVICE_TOKEN` | Control server, optional | Single-robot fallback for `robot-1`; use `DEVICE_TOKENS_JSON` for multiple IDs. |
| `HOST` | Control server | Bind address; Render requires `0.0.0.0`. |
| `PORT` | Control server and dashboard | Assigned by Render; do not hardcode a production port. |
| `ALLOWED_ORIGINS` | Control server | Comma-separated exact browser origins allowed by Socket.IO CORS. |
| `ENABLE_SIMULATOR` | Control server | Set `true` to enable the software simulator in production. |
| `NEXT_PUBLIC_CONTROL_SERVER_URL` | Dashboard build | Public HTTPS URL of the control server; Socket.IO selects `wss` automatically. |
| `NEXT_PUBLIC_REAL_ROBOT_ID` | Dashboard build | Default Robot ID for the real-robot setup. |
| `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` | Dashboard build | Google Maps JavaScript API key for the Photorealistic 3D map; restrict by website referrer and API. |

`ss/.env.example` and `ss/web/.env.example` contain templates without live
credentials. Local `.env` files are ignored by git.
For local ESP32 use, set the web template's `NEXT_PUBLIC_CONTROL_SERVER_URL`
to the host address reachable from both the browser and robot (not `localhost`
when the dashboard is opened from another device). Render supplies the public
HTTPS URL through the Blueprint.
