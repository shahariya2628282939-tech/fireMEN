// Prints fresh random secrets. Nothing is written to disk.
//   node scripts/gen-secrets.mjs
import { randomBytes } from "node:crypto";

const token = () => randomBytes(32).toString("base64url"); // 43 chars (server needs >= 32)

const dashboard = token();
const robot = token();
const simulator = token();
const deviceTokens = JSON.stringify({ "robot-1": robot, "sim-robot-1": simulator });

console.log(`
=== 1) Render -> your service -> Environment (paste these two) ===
DASHBOARD_TOKEN=${dashboard}
DEVICE_TOKENS_JSON=${deviceTokens}

=== 2) ESP32 firmware: use the same device token for either firmware ===
#define ROBOT_ID     "robot-1"
#define DEVICE_TOKEN "${robot}"
For direct wiring, run \`npm run robot:setup:direct\` to create the private
firmware/esp32_direct/config.h with your Wi-Fi and server settings.

=== 3) Python simulator: .env next to the two project folders ===
CONTROL_SERVER_URL=https://YOUR-APP.onrender.com
SIM_ESP32_ID=sim-device-1
SIM_GPS_ID=sim-gps-1
SIM_ROBOT_ID=sim-robot-1
SIM_DEVICE_TOKEN=${simulator}

=== 4) Physical robot identifiers: .env ===
REAL_ESP32_ID=
REAL_GPS_ID=
REAL_ROBOT_ID=robot-1

Dashboard sign-in token (what you type on the website) = DASHBOARD_TOKEN above.
Keep all of this private; never commit it.
`);
