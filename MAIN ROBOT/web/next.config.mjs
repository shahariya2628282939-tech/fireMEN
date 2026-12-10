import nextEnv from "@next/env";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
nextEnv.loadEnvConfig(projectRoot, process.env.NODE_ENV === "development");

function googleMapsApiKey() {
  const configuredKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY?.trim();
  if (configuredKey) return configuredKey;
  const envPath = resolve(projectRoot, ".env");
  if (!existsSync(envPath)) return "";

  const envContents = readFileSync(envPath, "utf8");
  const envKeyMatch = envContents.match(
    /^\s*NEXT_PUBLIC_GOOGLE_MAPS_API_KEY\s*=\s*(.+?)\s*$/im,
  );
  if (envKeyMatch) return envKeyMatch[1].replace(/^(['"])(.*)\1$/, "$2");

  const labelledKey = envContents.match(/^\s*Google API Key\s*-\s*(\S+)\s*$/im);
  return labelledKey?.[1] ?? "";
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",
  reactStrictMode: true,
  turbopack: {
    root: resolve(projectRoot, ".."),
  },
  env: {
    NEXT_PUBLIC_GOOGLE_MAPS_API_KEY: googleMapsApiKey(),
    NEXT_PUBLIC_SIM_ESP32_ID: process.env.SIM_ESP32_ID?.trim() || "sim-device-1",
    NEXT_PUBLIC_SIM_GPS_ID: process.env.SIM_GPS_ID?.trim() || "",
    NEXT_PUBLIC_SIM_ROBOT_ID: process.env.SIM_ROBOT_ID?.trim() || "sim-robot-1",
  },
  ...(process.env.NODE_ENV === "development" && {
    async rewrites() {
      const controlServerUrl =
        process.env.CONTROL_SERVER_PROXY_URL ?? "http://127.0.0.1:4100";

      return [
        {
          source: "/control-socket.io/:path*",
          destination: `${controlServerUrl}/socket.io/`,
        },
      ];
    },
  }),
};

export default nextConfig;
