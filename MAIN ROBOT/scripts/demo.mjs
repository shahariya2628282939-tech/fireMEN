// One-command launcher.
//
//   npm run demo          dashboard + server; click Simulator to start the demo
//   npm run demo:sim      dashboard + server + Python simulator
//   npm run demo:real     dashboard + server, listening on your Wi-Fi/LAN for the
//                         real ESP32 robot (no simulator)
//   npm run demo:both     everything: simulator AND real robot at the same time
//                         (pick sim-robot-1 or robot-1 in the dashboard)
//
// It creates .env with fresh random tokens on first run, installs what is
// missing, starts everything, and prints the URL and sign-in token.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  c, envPath, fail, isWindows, lanAddresses, nodeVersionOk, ok, readEnv, root,
  simDir, upsertEnv, waitForHealth, warn,
} from "./lib.mjs";

const flags = new Set(process.argv.slice(2));
const realMode = flags.has("--real");
const bothMode = flags.has("--both");
const withSimulator = flags.has("--sim") || bothMode;
const listenOnLan = realMode || bothMode;

if (!nodeVersionOk()) {
  fail(`Node.js ${process.versions.node} is too old. Install Node 20.11 or newer from https://nodejs.org`);
  process.exit(1);
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    stdio: "inherit",
    shell: isWindows && !options.noShell,
    ...options,
  });
}

// 1) Credentials (.env) -------------------------------------------------------
await import("./bootstrap.mjs");
if (listenOnLan && readEnv().HOST !== "0.0.0.0") {
  upsertEnv("HOST", "0.0.0.0");
  warn("Set HOST=0.0.0.0 in .env so the real robot can reach this computer over Wi-Fi.");
}
const env = readEnv();
const apiPort = Number(env.PORT || 4100);

// 2) Node dependencies --------------------------------------------------------
if (!existsSync(resolve(root, "node_modules", "next"))) {
  console.log(c.cyan("Installing Node packages (first run only, a few minutes)..."));
  const install = run("npm", ["install"], { cwd: root });
  if (install.status !== 0) {
    fail("npm install failed. Fix the error above and run the command again.");
    process.exit(1);
  }
}
ok("Node packages ready");

// 3) Python simulator environment --------------------------------------------
let simPython = null;
if (withSimulator) {
  simPython = prepareSimulator();
  if (!simPython) warn("Continuing without the Python simulator (dashboard + server only).");
}

function findPython() {
  for (const candidate of [["python3"], ["python"], ["py", "-3"]]) {
    const result = spawnSync(candidate[0], [...candidate.slice(1), "--version"], {
      encoding: "utf8",
      shell: isWindows,
    });
    const match = /Python (\d+)\.(\d+)/.exec(`${result.stdout}${result.stderr}`);
    if (result.status === 0 && match && (Number(match[1]) > 3 || Number(match[2]) >= 10)) {
      return candidate;
    }
  }
  return null;
}

function prepareSimulator() {
  if (!existsSync(resolve(simDir, "server", "app.py"))) {
    warn(`Simulator folder not found at ${simDir}. Keep "ss" and "fire-fighting-robot-demo" side by side.`);
    return null;
  }
  const venvPython = isWindows
    ? resolve(simDir, ".venv", "Scripts", "python.exe")
    : resolve(simDir, ".venv", "bin", "python");
  if (!existsSync(venvPython)) {
    const python = findPython();
    if (!python) {
      fail("Python 3.10+ not found. Install it from https://python.org (tick \"Add to PATH\").");
      return null;
    }
    console.log(c.cyan("Creating the simulator's Python environment (first run only)..."));
    const created = run(python[0], [...python.slice(1), "-m", "venv", ".venv"], { cwd: simDir });
    if (created.status !== 0) return null;
  }
  const stamp = resolve(simDir, ".venv", ".deps-installed");
  const requirements = resolve(simDir, "requirements.txt");
  const stale = !existsSync(stamp) || statSync(stamp).mtimeMs < statSync(requirements).mtimeMs;
  if (stale) {
    console.log(c.cyan("Installing simulator packages..."));
    const installed = run(venvPython, ["-m", "pip", "install", "-r", "requirements.txt"], {
      cwd: simDir,
      noShell: true,
    });
    if (installed.status !== 0) {
      fail("pip install failed. Check your internet connection and try again.");
      return null;
    }
    writeFileSync(stamp, new Date().toISOString());
  }
  ok("Python simulator ready");
  return venvPython;
}

// 4) Start everything ---------------------------------------------------------
const children = [];
let shuttingDown = false;

function start(tag, color, command, args, options = {}) {
  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: !isWindows,
    ...options,
  });
  const pipe = (stream, out) => {
    let pending = "";
    stream.on("data", (chunk) => {
      pending += chunk.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) out.write(`${color(tag.padEnd(4))} ${line}\n`);
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on("exit", (code) => {
    if (!shuttingDown) {
      fail(`${tag} stopped (exit code ${code}). Scroll up for the error; stopping everything.`);
      shutdown(1);
    }
  });
  children.push(child);
  return child;
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (isWindows) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    // already gone
  }
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(c.dim("\nStopping..."));
  children.forEach(killTree);
  setTimeout(() => process.exit(code), 400);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

const tsxCli = resolve(root, "node_modules", "tsx", "dist", "cli.mjs");
const serverEnv = { ...process.env, NODE_ENV: "development" };
if (existsSync(tsxCli)) {
  start("api", c.yellow, process.execPath, [tsxCli, "watch", "src/index.ts"], {
    cwd: resolve(root, "server"),
    env: serverEnv,
  });
} else {
  start("api", c.yellow, "npm", ["run", "dev", "-w", "@fire-robot/server"], {
    cwd: root,
    env: serverEnv,
    shell: isWindows,
  });
}
start("web", c.cyan, "npm", ["run", "dev", "-w", "@fire-robot/web"], {
  cwd: root,
  shell: isWindows,
});

const healthy = await waitForHealth(`http://127.0.0.1:${apiPort}/health`);
if (!healthy) {
  fail(`The control server did not come up on port ${apiPort}. Scroll up for its error.`);
  shutdown(1);
} else {
  if (simPython) {
    start("sim", c.green, simPython, ["-m", "server.app"], {
      cwd: simDir,
      env: {
        ...process.env,
        CONTROL_SERVER_URL: `http://127.0.0.1:${apiPort}`,
        PYTHONUNBUFFERED: "1",
      },
    });
  }
  printBanner();
}

function printBanner() {
  const lan = lanAddresses()[0];
  const bar = c.bold("=".repeat(64));
  console.log(`\n${bar}`);
  console.log(c.bold("  Fire Robot Control Center is running"));
  console.log(bar);
  console.log(`  Dashboard : ${c.cyan("http://localhost:3000")}   (first load compiles the map: wait ~20 s)`);
  console.log(`  Sign-in token (paste on the site):\n    ${c.bold(env.DASHBOARD_TOKEN ?? "(see .env)")}`);
  if (simPython) {
    console.log(`  Simulator : robot id ${c.bold("sim-robot-1")}  (its own room view: http://127.0.0.1:8000)`);
  }
  if (listenOnLan) {
    console.log(`  Real robot: robot id ${c.bold("robot-1")}`);
    if (lan) {
      console.log(`    ESP32 must connect to ${c.bold(lan.address)} port ${apiPort} (no TLS).`);
      console.log(`    Auto-fill its config:  ${c.cyan("npm run robot:setup")}`);
    } else {
      warn("No LAN address found. Connect this computer to the same Wi-Fi as the robot.");
    }
    warn(`If the robot cannot connect, allow Node.js / port ${apiPort} through the firewall.`);
  }
  console.log(`  Stop      : press ${c.bold("Ctrl+C")}`);
  console.log(`${bar}\n`);
  if (!existsSync(envPath)) warn(".env was not found; credentials are missing.");
}
