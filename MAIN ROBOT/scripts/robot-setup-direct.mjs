// Writes firmware/esp32_direct/config.h for the directly wired ESP32 robot.
// The device token is shared with the control server, never with the browser.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { c, fail, lanAddresses, ok, readEnv, root, warn } from "./lib.mjs";

const targetDir = process.argv.includes("--gateway") ? "esp32_gateway" : "esp32_direct";
const sketchName = targetDir === "esp32_gateway" ? "esp32_gateway.ino" : "esp32_direct.ino";
const firmwareDir = resolve(root, "firmware", targetDir);
const configPath = resolve(firmwareDir, "config.h");
const examplePath = resolve(firmwareDir, "config.example.h");
const env = readEnv();
const rl = createInterface({ input: process.stdin, output: process.stdout });
const lines = rl[Symbol.asyncIterator]();

async function ask(question, fallback = "") {
  const suffix = fallback ? c.dim(` [${fallback}]`) : "";
  process.stdout.write(`${question}${suffix}: `);
  const next = await lines.next();
  if (next.done) {
    process.stdout.write("\n");
    return fallback;
  }
  return String(next.value).trim() || fallback;
}

const cString = (value) => `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

function localDeviceToken(robotId) {
  try {
    const map = JSON.parse(env.DEVICE_TOKENS_JSON ?? "{}");
    if (typeof map[robotId] === "string") return map[robotId];
  } catch {
    // Prompt for the matching server token below.
  }
  return robotId === "robot-1" ? env.DEVICE_TOKEN ?? "" : "";
}

console.log(c.bold("\nDirect ESP32 robot setup\n"));
console.log("Use a 2.4 GHz Wi-Fi network. The ESP32 connects to the control server on boot.\n");

const ssid = await ask("Wi-Fi name (SSID)");
const password = await ask("Wi-Fi password");
const robotId = await ask(
  "Robot ID (must match DEVICE_TOKENS_JSON)",
  env.REAL_ROBOT_ID || env.NEXT_PUBLIC_REAL_ROBOT_ID || "robot-1",
);
if (!ssid || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(robotId)) {
  fail("A Wi-Fi name and a valid Robot ID are required.");
  rl.close();
  process.exit(1);
}

console.log("\nWhere is the control server?");
console.log("  1) On this computer, reachable from the robot's Wi-Fi");
console.log("  2) Public HTTPS server (Railway, Render, or another host)");
const choice = await ask("Choose 1 or 2", "1");

let host;
let port;
let tls;
if (choice === "2") {
  const defaultUrl = env.NEXT_PUBLIC_CONTROL_SERVER_URL?.startsWith("https://")
    ? env.NEXT_PUBLIC_CONTROL_SERVER_URL
    : "https://firefighter-xx3d.onrender.com";
  const input = await ask("Control server URL (e.g. https://your-server.example.com)", defaultUrl);
  let url;
  try {
    url = new URL(input);
  } catch {
    fail("Enter a valid http:// or https:// server URL.");
    rl.close();
    process.exit(1);
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    fail("Use a server origin only, without credentials, path, query, or fragment.");
    rl.close();
    process.exit(1);
  }
  host = url.hostname;
  port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  tls = url.protocol === "https:" ? 1 : 0;
} else if (choice === "1") {
  const lan = lanAddresses();
  host = await ask("This computer's LAN IP (not localhost)", lan[0]?.address ?? "");
  port = Number(env.PORT || 4100);
  tls = 0;
  if (env.HOST !== "0.0.0.0") {
    warn("Your .env server is bound to localhost, so the ESP32 cannot reach it. Run `npm run demo:real` to enable LAN access.");
  }
  if (!host) {
    fail("The server's LAN IP is required.");
    rl.close();
    process.exit(1);
  }
} else {
  fail("Choose 1 for a local server or 2 for a public HTTPS server.");
  rl.close();
  process.exit(1);
}

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  fail("The control server port must be between 1 and 65535.");
  rl.close();
  process.exit(1);
}

const storedToken = localDeviceToken(robotId);
const tokenPrompt = `Device API key/token for ${robotId} (same value as the server's DEVICE_TOKENS_JSON)`;
const tokenInput = await ask(
  storedToken ? `${tokenPrompt} (press Enter to use the local .env token)` : tokenPrompt,
);
const token = tokenInput || storedToken;
if (token.length < 32) {
  fail("The device token must contain at least 32 characters.");
  rl.close();
  process.exit(1);
}

const hasGps = (await ask("Is a GPS module connected? (y/n)", "n")).toLowerCase().startsWith("y");
let fallback = { enabled: 0, lat: "22.3569", lng: "91.7832" };
if (!hasGps) {
  const useFallback = (await ask("Use a fixed TEST location on the map? (y/n)", "n"))
    .toLowerCase()
    .startsWith("y");
  if (useFallback) {
    fallback = {
      enabled: 1,
      lat: await ask("Test latitude", fallback.lat),
      lng: await ask("Test longitude", fallback.lng),
    };
    const latitude = Number(fallback.lat);
    const longitude = Number(fallback.lng);
    if (
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    ) {
      fail("The test coordinates are invalid.");
      rl.close();
      process.exit(1);
    }
  }
}
rl.close();

if (existsSync(configPath)) {
  const backupPath = `${configPath}.bak`;
  copyFileSync(configPath, backupPath);
  warn(`Existing private config backed up to ${backupPath}`);
}

let config = readFileSync(examplePath, "utf8");
const values = {
  WIFI_SSID: cString(ssid),
  WIFI_PASSWORD: cString(password),
  SERVER_HOST: cString(host),
  SERVER_PORT: String(port),
  SERVER_USE_TLS: String(tls),
  ROBOT_ID: cString(robotId),
  DEVICE_TOKEN: cString(token),
  FALLBACK_POSITION_ENABLED: String(fallback.enabled),
  FALLBACK_LAT: String(Number(fallback.lat)),
  FALLBACK_LNG: String(Number(fallback.lng)),
};
for (const [name, value] of Object.entries(values)) {
  const pattern = new RegExp(`^#define ${name} .*?$`, "m");
  if (!pattern.test(config)) {
    fail(`Could not find ${name} in config.example.h; no config was written.`);
    process.exit(1);
  }
  config = config.replace(pattern, `#define ${name} ${value}`);
}

writeFileSync(configPath, config, { mode: 0o600 });
ok(`Wrote private config: ${configPath}`);
console.log(`
Next:
  1. Set the same ${robotId} device token in the control server's DEVICE_TOKENS_JSON,
     then restart/redeploy the server if you changed it.
  2. Open firmware/${targetDir}/${sketchName} in Arduino IDE, choose
     "ESP32 Dev Module", install the listed libraries, and upload.
  3. Open Serial Monitor at 115200 baud. The ESP32 reconnects to Wi-Fi and the
     server automatically after power-up; the website's Real robot panel still
     needs ${robotId} selected before showing it.
  4. For a live map position, connect GPS and set NEXT_PUBLIC_GOOGLE_MAPS_API_KEY
     in the dashboard deployment. A test fallback is not the robot's real location.
`);
