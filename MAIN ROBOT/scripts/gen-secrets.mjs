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

=== 2) ESP32 firmware: ss/firmware/esp32_gateway/config.h ===
#define ROBOT_ID     "robot-1"
#define DEVICE_TOKEN "${robot}"

=== 3) Python simulator: .env next to the two project folders ===
CONTROL_SERVER_URL=https://YOUR-APP.onrender.com
SIM_ROBOT_ID=sim-robot-1
SIM_DEVICE_TOKEN=${simulator}

Dashboard sign-in token (what you type on the website) = DASHBOARD_TOKEN above.
Keep all of this private; never commit it.
`);
