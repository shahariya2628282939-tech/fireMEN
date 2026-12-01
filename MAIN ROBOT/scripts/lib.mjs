// Small helpers shared by demo.mjs, robot-setup.mjs and doctor.mjs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const envPath = resolve(root, ".env");
export const simDir = resolve(root, "..", "fire-fighting-robot-demo");
export const isWindows = process.platform === "win32";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
export const c = {
  green: paint("32"),
  red: paint("31"),
  yellow: paint("33"),
  cyan: paint("36"),
  dim: paint("2"),
  bold: paint("1"),
};
export const ok = (message) => console.log(`${c.green("✔")} ${message}`);
export const warn = (message) => console.log(`${c.yellow("!")} ${message}`);
export const fail = (message) => console.log(`${c.red("✘")} ${message}`);

/** Parse a simple KEY=value .env file (no export, no multiline values). */
export function readEnv(path = envPath) {
  const values = {};
  if (!existsSync(path)) return values;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return values;
}

/** Set KEY=value in the .env file, replacing an existing line or appending. */
export function upsertEnv(key, value, path = envPath) {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = text.split(/\r?\n/);
  const pattern = new RegExp(`^\\s*${key}\\s*=`);
  const index = lines.findIndex((line) => pattern.test(line));
  const next = `${key}=${value}`;
  if (index >= 0) lines[index] = next;
  else {
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(next, "");
  }
  writeFileSync(path, lines.join("\n"), { mode: 0o600 });
}

/** Private LAN IPv4 addresses of this computer (what the ESP32 must connect to). */
export function lanAddresses() {
  const found = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) {
        found.push({ name, address: address.address });
      }
    }
  }
  const isPrivate = ({ address }) =>
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
  return found.sort((a, b) => Number(isPrivate(b)) - Number(isPrivate(a)));
}

export async function waitForHealth(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((done) => setTimeout(done, 700));
  }
  return false;
}

export function nodeVersionOk() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 20 || (major === 20 && minor >= 11);
}
