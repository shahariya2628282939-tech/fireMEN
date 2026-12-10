# Render deployment (and Vercel + Railway alternative)

## One-service Render deployment

The recommended quick setup is a single Render Web Service that serves the
dashboard and proxies its Socket.IO connection to the control server. This
avoids separate frontend/backend URLs and CORS configuration.

1. In Render, choose **New → Blueprint** and select this GitHub repository.
   Use the root-level `render.yaml` Blueprint file; it sets the app's Root
   Directory to `MAIN ROBOT`.
2. Create the service from the Blueprint. It builds with `npm ci` and
   `npm run build`, starts with `npm start`, and uses `/health` for health
   checks. Render generates `DASHBOARD_TOKEN` and `DEVICE_TOKEN`; copy these
   privately from the service's **Environment** page.
3. Once the service is **Live**, open `https://<service-name>.onrender.com` and
   sign in with `DASHBOARD_TOKEN`. Verify
   `https://<service-name>.onrender.com/health` returns `{"ok":true}`.
4. Run `npm run robot:setup:direct` from this directory. Choose public HTTPS,
   enter the Render URL, Robot ID `robot-1`, and the exact `DEVICE_TOKEN` from
   Render. Upload the generated config to the ESP32 and confirm telemetry
   reaches the website.
5. Optional: set `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` and WhatsApp Cloud API
   variables in Render's **Environment** settings. See
   [`DEPLOYMENT.md`](./DEPLOYMENT.md) for WhatsApp template setup.

The Blueprint uses Render's Free plan. Free services can spin down after
inactivity and are not suitable for dependable always-on fire monitoring or
emergency response. Upgrade to an always-on plan if continuous operation is
required; the Blueprint does not select or purchase a paid plan.

## Separate-service deployment alternative

The dashboard and control server are separate services:

- **Vercel** builds the Next.js dashboard as a static site.
- **Railway** runs the persistent Node.js Socket.IO server. Do not deploy this
  server as a Vercel serverless function; it owns live robot sessions and
  control leases.

Both deployment configs are in this directory. In each provider, set the
project/service root directory to `MAIN ROBOT`.

## 1. Deploy the control server to Railway

1. Create a Railway project from this GitHub repository and add a service.
   Set its **Root Directory** to `MAIN ROBOT`. Railway reads `railway.toml` for
   the build, start, health-check, and restart settings.
2. In the service's **Variables**, add:
   - `HOST` = `0.0.0.0`
   - `DASHBOARD_TOKEN` = a new random secret with at least 32 characters
   - `DEVICE_TOKENS_JSON` = a JSON object mapping Robot IDs to unique secrets,
     for example `{"robot-1":"<fresh-device-token>"}`
   - `ALLOWED_ORIGINS` = the exact Vercel dashboard origin, including
     `https://` (for example `https://your-project.vercel.app`)
   - `ENABLE_SIMULATOR` = `true` if you want to use the software simulator
3. Generate a Railway public domain in **Settings → Networking**. The domain
   will be the backend URL used by the dashboard. Railway provides `PORT`;
   do not set a fixed production port.
4. Confirm the deployment is healthy at `https://<railway-domain>/health`.
   It should return `{"ok":true}`.

Generate private tokens locally with:

```sh
node scripts/gen-secrets.mjs
```

Save generated values only in Railway's Variables and any private device
configuration. Never put dashboard or device tokens in `NEXT_PUBLIC_*`
variables or commit them.

## 2. Deploy the dashboard to Vercel

1. Import the same repository into Vercel. Set **Root Directory** to
   `MAIN ROBOT` and leave the framework preset as **Other** (the checked-in
   `vercel.json` sets this up).
2. Add these Vercel environment variables for the environments you deploy:
   - `NEXT_PUBLIC_CONTROL_SERVER_URL` = the Railway public URL, with `https://`
     and no trailing path
   - `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` = a Maps JavaScript API key if the map
     feature is needed; restrict it to your dashboard's website referrers
3. Deploy. The Vercel build runs `npm ci` and `npm run build:vercel`, which
   builds the static export and stages it in the configured output directory.
4. Ensure Railway's `ALLOWED_ORIGINS` exactly matches the deployed Vercel
   origin. If you use a custom domain, include that origin as well and redeploy
   the Railway service. Preview deployments need their own exact origin added
   if you want them to connect to the backend.

The Railway service requires both `DASHBOARD_TOKEN` and at least one device
token at startup. Sign into the dashboard with `DASHBOARD_TOKEN`; Robot IDs
must have a corresponding entry in `DEVICE_TOKENS_JSON`.

## Connect a directly wired ESP32

The website's dashboard sign-in token (`DASHBOARD_TOKEN`) is not the robot's
API key. The ESP32 device token is the secret configured for its Robot ID in
Railway's `DEVICE_TOKENS_JSON`. Keep it out of browser variables and website
source. Run the direct firmware setup from `MAIN ROBOT`:

```sh
npm run robot:setup:direct
```

Choose the public HTTPS server and enter the exact Robot ID/token configured
on Railway. The helper creates the ignored, private
`firmware/esp32_direct/config.h`; open `esp32_direct.ino` in Arduino IDE and
upload it to **ESP32 Dev Module**. On boot the ESP32 reconnects to Wi-Fi and
the server automatically. In the website's **Real robot** panel, select the
same Robot ID to see its telemetry.

The same direct-wiring sketch is also available at
`firmware/esp32_gateway/esp32_gateway.ino`. To configure that copy, use
`npm run robot:setup:gateway`; it writes a private config in that folder.

Live map location requires a GPS fix; the animated 3D map also requires a
valid, referrer-restricted `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` with Maps 3D
access. Direct firmware supports manual movement, STOP, Autopilot obstacle
avoidance, telemetry and flame/pump reporting. GPS waypoint and return-home
navigation are not supported without additional heading/odometry hardware.

## Optional: connect an UNO-based robot through its ESP32 gateway

```sh
npm run robot:setup
```

This keeps the UNO firmware at `firmware/uno_robot` connected through the
UART gateway in `firmware/esp32_uno_gateway`. Use a 2.4 GHz Wi-Fi network and
keep the generated private configuration out of source control.

## Environment variable reference

| Variable | Set in | Purpose |
| --- | --- | --- |
| `DASHBOARD_TOKEN` | Railway | Private dashboard sign-in token (32+ characters). |
| `DEVICE_TOKENS_JSON` | Railway | Private JSON map of Robot IDs to unique device tokens (32+ characters each). |
| `HOST` | Railway | Bind address; use `0.0.0.0`. |
| `PORT` | Railway | Assigned by the platform; do not hardcode it. |
| `ALLOWED_ORIGINS` | Railway | Comma-separated exact dashboard origins. |
| `ENABLE_SIMULATOR` | Railway | Set `true` to enable the software simulator in production. |
| `NEXT_PUBLIC_CONTROL_SERVER_URL` | Vercel | Public HTTPS URL of the Railway control server. |
| `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` | Vercel | Browser-visible Maps key; restrict by website referrer and API. |

Local `.env` files are ignored by git. Keep production credentials in the
providers' environment-variable settings.
