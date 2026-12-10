// Health check: tells you exactly what is missing before you waste time.
//   npm run doctor
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  c, envPath, fail, isWindows, lanAddresses, nodeVersionOk, ok, readEnv, root, simDir, warn,
} from "./lib.mjs";

let problems = 0;
const bad = (message) => { problems += 1; fail(message); };

console.log(c.bold("\nFire Robot doctor\n"));

nodeVersionOk() ? ok(`Node.js ${process.versions.node}`) : bad(`Node.js ${process.versions.node} is too old (need 20.11+)`);

existsSync(resolve(root, "node_modules", "next"))
  ? ok("Node packages installed")
  : bad("Node packages missing -> run `npm install` (or just `npm run demo`)");

// .env ------------------------------------------------------------------------
const env = readEnv();
if (!existsSync(envPath)) {
  bad(".env missing -> `npm run demo` creates it with fresh tokens");
} else {
  (env.DASHBOARD_TOKEN ?? "").length >= 32
    ? ok("DASHBOARD_TOKEN set")
    : bad("DASHBOARD_TOKEN missing or shorter than 32 characters");
  try {
    const tokens = JSON.parse(env.DEVICE_TOKENS_JSON ?? "{}");
    for (const id of ["robot-1", "sim-robot-1"]) {
      (tokens[id] ?? "").length >= 32 ? ok(`Device token for ${id}`) : bad(`No device token (>=32 chars) for ${id}`);
    }
  } catch {
    bad("DEVICE_TOKENS_JSON is not valid JSON");
  }
  env.HOST === "0.0.0.0"
    ? ok("Server listens on the LAN (HOST=0.0.0.0): a real robot can connect")
    : warn("HOST=127.0.0.1: only this PC can reach the server. For the real robot run `npm run demo:real`");
}

// Python simulator ---------------------------------------------------------------
if (!existsSync(resolve(simDir, "server", "app.py"))) {
  warn(`Simulator folder not found at ${simDir}. Real-robot mode still works.`);
} else {
  let found = null;
  for (const candidate of [["python3"], ["python"], ["py", "-3"]]) {
    const r = spawnSync(candidate[0], [...candidate.slice(1), "--version"], { encoding: "utf8", shell: isWindows });
    const m = /Python (\d+)\.(\d+)/.exec(`${r.stdout}${r.stderr}`);
    if (r.status === 0 && m && (Number(m[1]) > 3 || Number(m[2]) >= 10)) { found = `${m[0]}`; break; }
  }
  found ? ok(found) : bad("Python 3.10+ not found (needed for the simulator) -> https://python.org");
  existsSync(resolve(simDir, ".venv")) ? ok("Simulator environment created") : warn("Simulator packages not installed yet (`npm run demo` does it)");
}

// Ports ---------------------------------------------------------------------------
function portFree(port) {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.once("listening", () => server.close(() => done(true)));
    server.listen(port, "0.0.0.0");
  });
}
const apiPort = Number(env.PORT || 4100);
for (const [port, label] of [[3000, "dashboard"], [apiPort, "control server"], [8000, "simulator"]]) {
  (await portFree(port))
    ? ok(`Port ${port} free (${label})`)
    : warn(`Port ${port} is in use (${label}): fine if it is already running, otherwise close the other program`);
}

// Is the server up? --------------------------------------------------------------------
try {
  const response = await fetch(`http://127.0.0.1:${apiPort}/health`, { signal: AbortSignal.timeout(1500) });
  response.ok ? ok("Control server is running") : warn("Control server answered but is not healthy");
} catch {
  warn("Control server is not running right now (start it with `npm run demo`)");
}

// Real robot -----------------------------------------------------------------------------
console.log(c.bold("\nReal robot\n"));
const lan = lanAddresses();
lan.length
  ? ok(`This PC on the LAN: ${lan.map((entry) => `${entry.address} (${entry.name})`).join(", ")}`)
  : warn("No LAN address found: connect this PC to the same Wi-Fi as the robot");

const directConfigPath = resolve(root, "firmware", "esp32_direct", "config.h");
const unoConfigPath = resolve(root, "firmware", "esp32_uno_gateway", "config.h");
const configPath = [directConfigPath, unoConfigPath].find(existsSync);
if (!configPath) {
  warn("ESP32 config.h missing -> run `npm run robot:setup:direct` for direct wiring");
} else {
  const config = readFileSync(configPath, "utf8");
  const read = (name) => new RegExp(`#define\\s+${name}\\s+"?([^"\\r\\n]*)"?`).exec(config)?.[1]?.trim();
  const robotId = read("ROBOT_ID") || "robot-1";
  ok(`ESP32 config.h found (${configPath === directConfigPath ? "direct wiring" : "UNO gateway"})`);
  try {
    const expected = JSON.parse(env.DEVICE_TOKENS_JSON ?? "{}")[robotId];
    read("DEVICE_TOKEN") === expected
      ? ok(`ESP32 token matches the server for ${robotId}`)
      : bad(`ESP32 token does NOT match .env for ${robotId} -> rerun the matching robot setup command`);
  } catch { /* already reported above */ }
  if (read("SERVER_USE_TLS") === "0") {
    const host = read("SERVER_HOST");
    lan.some((entry) => entry.address === host)
      ? ok(`ESP32 points at this PC (${host})`)
      : warn(`ESP32 points at ${host}, which is not this PC's address (${lan[0]?.address ?? "unknown"})`);
  }
}

try {
  const { SerialPort } = await import("serialport");
  const ports = await SerialPort.list();
  ports.length
    ? ok(`USB serial ports: ${ports.map((p) => p.path).join(", ")}`)
    : warn("No USB serial port detected (plug in the UNO/ESP32 to upload firmware)");
} catch {
  warn("serialport package not available; skipped USB check");
}

console.log(
  problems
    ? c.red(`\n${problems} problem(s) to fix.\n`)
    : c.green("\nNo blocking problems detected. Review any warnings above.\n"),
);
process.exit(problems ? 1 : 0);
