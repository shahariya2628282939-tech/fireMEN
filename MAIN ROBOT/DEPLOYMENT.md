# Deployment

## Architecture

For a simple deployment, the Render Blueprint below runs the static dashboard
and persistent Socket.IO server in one Node.js web service. The dashboard
proxies its Socket.IO connection to the server on the same origin. The server
owns in-memory device sessions and control leases, so it must run as a
persistent service rather than a serverless function. Vercel + Railway remains
available as a separate-service alternative. A cloud deployment does not
expose a USB serial port.

## Deploy the dashboard and control server to Render

1. Push the repository to GitHub. In Render, choose **New → Blueprint** and
   select the repository. Use the root-level `render.yaml` Blueprint file; it
   sets the app's Root Directory to `MAIN ROBOT`.
2. Review the Blueprint and create the service. It builds with `npm ci` and
   `npm run build`, then starts both the website and Socket.IO server with
   `npm start`. Render generates private `DASHBOARD_TOKEN` and `DEVICE_TOKEN`
   values automatically. The `/health` check is proxied to the control server.
3. Wait until the service is **Live**, then open
   `https://<service-name>.onrender.com`. Sign into the dashboard with
   `DASHBOARD_TOKEN` from the Render service's **Environment** page.
4. Configure the ESP32 against that same public HTTPS origin. From `MAIN ROBOT`,
   run `npm run robot:setup:direct`, choose public HTTPS, enter the Render URL,
   Robot ID `robot-1`, and the `DEVICE_TOKEN` from the Render service's
   **Environment** page. Upload the generated firmware configuration.
5. Check `https://<service-name>.onrender.com/health` returns
   `{"ok":true}`, then connect the ESP32 and confirm the dashboard shows live
   telemetry before testing controls. See
   [`firmware/esp32_direct/README.md`](./firmware/esp32_direct/README.md) for
   wiring and safe hardware testing.

This Blueprint intentionally uses Render's **Free** plan as requested. Free
services can spin down after inactivity and may take time to wake; this is for
testing/demo use, not dependable, always-on fire monitoring or emergency
response. It is not safe to rely on the robot as a primary fire alarm.

The Render setup keeps the dashboard and API on the same origin, so it does not
need `NEXT_PUBLIC_CONTROL_SERVER_URL` or CORS allow-list changes. Simulator
support is off by default. To enable it, set `ENABLE_SIMULATOR=true` and add a
valid token for the simulator Robot ID to `DEVICE_TOKENS_JSON`; do not reuse
the physical robot's token.

For WhatsApp alerts, configure the optional Meta Cloud API variables in the
same Render service's **Environment** page. Follow
[`WhatsApp fire alerts`](./DEPLOYMENT.md#whatsapp-fire-alerts) and keep the API
token server-side.

## Deploy the dashboard to Vercel

1. Import the repository in Vercel and set **Root Directory** to `MAIN ROBOT`.
   The root `vercel.json` selects Vercel's **Other** framework preset, builds
   the web workspace, and stages the static site in the `public` output
   directory. This avoids invoking the Next.js server adapter for a static
   export.
2. Set `NEXT_PUBLIC_CONTROL_SERVER_URL` in the Vercel project to the public
   HTTPS URL of the persistent Socket.IO backend, for example
   `https://control.example.com`. Set `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` to a
   Google Maps Platform key with the Maps JavaScript API enabled. Restrict the
   key to the dashboard's website referrers.
3. Deploy from the Vercel UI, or from the repository root using the npm scripts:

   ```sh
   npm run deploy:preview
   npm run deploy:prod
   ```

   The first command creates a preview deployment; the second deploys to
   production. The Vercel CLI will prompt to link the project on first use.

`NEXT_PUBLIC_CONTROL_SERVER_URL` and `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` are
browser-visible configuration. Restrict the Maps key by website referrer and
API. Do not put dashboard or device tokens in `NEXT_PUBLIC_*` variables.

## Deploy the control server to Railway

Set the Railway service **Root Directory** to `MAIN ROBOT`. The checked-in
`railway.toml` builds and starts the server workspace and configures `/health`
as its health check. Railway must run this as a persistent service that
supports long-lived Socket.IO connections, not as a serverless function.

- Set `DASHBOARD_TOKEN` and `DEVICE_TOKENS_JSON` to fresh private secrets.
- Set `HOST=0.0.0.0`; Railway supplies `PORT`.
- Set `ALLOWED_ORIGINS` to the exact Vercel dashboard origin(s), comma-separated.
- Set `ENABLE_SIMULATOR=true` if production simulator support is required.
- `OSRM_ROUTING_URL` (optional): base URL for an OSRM-compatible driving router.
  Simulator waypoint and return-home missions follow its road geometry and are
  rejected if routing fails or either endpoint is more than 100 m from a road.
  The default is the public OSRM demo service; use a self-hosted router for
  production or sensitive location data.

Generate tokens locally with `node scripts/gen-secrets.mjs`; store them only in
Railway's Variables. Set `NEXT_PUBLIC_CONTROL_SERVER_URL` in Vercel to the
Railway public HTTPS URL, then confirm the exact Vercel origin is allowed in
Railway before connecting. For full setup steps, see
[`README-DEPLOY.md`](./README-DEPLOY.md).

### WhatsApp fire alerts

The authenticated control server sends one WhatsApp template message when a
physical robot first reports fire; it does not send repeated messages for each
telemetry update. It sends another alert after fire clears and is detected
again, or after telemetry has been stale for five seconds. Simulator readings
do not send alerts.

1. Set up Meta WhatsApp Cloud API and create/approve a message template with
   exactly two body placeholders, for example:
   `Fire detected by {{1}}. Location: {{2}}. Check the fire response dashboard.`
   The recipient must have opted in to receive WhatsApp messages from your
   business.
2. Add `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`,
   `WHATSAPP_ALERT_TO`, `WHATSAPP_ALERT_TEMPLATE`, and
   `WHATSAPP_ALERT_LANGUAGE` to the persistent server's private environment
   variables. Use the recipient's international phone number; the server
   removes an optional leading `+` for Meta's API.
   `WHATSAPP_GRAPH_API_VERSION` is optional and defaults to `v22.0`.
3. Keep the access token on the server only—never put it in `NEXT_PUBLIC_*`,
   the website, or ESP32 `config.h`. The server reports API/network errors in
   its logs. With no WhatsApp credentials configured, website monitoring and
   control continue to work and WhatsApp alerts remain disabled.

For local development, install dependencies and run the server from this
directory:

```sh
npm ci
npm run build -w @fire-robot/server
npm start -w @fire-robot/server
```

Enter the configured dashboard token at sign-in. A Robot ID is accepted only
when the backend has a corresponding device token; arbitrary IDs are not
automatically trusted or linked. Keep tokens out of source control and logs.

## Local Arduino telemetry bridge

On the PC or Raspberry Pi physically connected to the Arduino, install the
repository dependencies and configure `SERIAL_SERVER_URL` to the same public
Socket.IO backend. Set `SERIAL_PORT` to the board's device path and
`SERIAL_ROBOT_ID` to an ID with a configured device token, then run:

```sh
npm ci
npm run bridge
```

The USB bridge above is deliberately **read-only** (monitoring/debugging over a
USB cable): it reports the UNO sensor readings and ignores every `robot:command`
event, and the server rejects commands for telemetry marked `monitor`.

## Physical robot over Wi-Fi (direct ESP32)

For the listed wiring with sensors, motors, pump, servo, and GPS connected
directly to one ESP32 (without an UNO), use
[`firmware/esp32_direct`](./firmware/esp32_direct/README.md). Run
`npm run robot:setup:direct` to create its private configuration. The same
direct-wiring firmware is available at `firmware/esp32_gateway`; use
`npm run robot:setup:gateway` when compiling from that folder. Its autopilot
provides local obstacle avoidance and flame response, not GPS waypoint
navigation.

The separate UNO-based robot remains available with `firmware/uno_robot`
(Arduino UNO) and `firmware/esp32_uno_gateway` (ESP32 UART gateway). Run
`npm run robot:setup` to configure that gateway. It connects to the same
control server and uses the same device contract as the simulator.

The separate Python room simulator (`../demo ROBOT`) connects to the same
Socket.IO server using `CONTROL_SERVER_URL`, `SIM_ROBOT_ID` and its matching
entry in `DEVICE_TOKENS_JSON`, and answers missions like the ESP32 gateway.
Run it with `npm run demo:sim`; the launcher loads the shared `.env` settings.

## Checks

From the repository root:

```sh
npm ci
npm test
npm run build
cd fire-fighting-robot-demo
python -m unittest discover -s tests -v
```

Passing these checks verifies software behavior and builds only; it does not
verify physical wiring, electrical safety, radio/network coverage, or robot
operation.
