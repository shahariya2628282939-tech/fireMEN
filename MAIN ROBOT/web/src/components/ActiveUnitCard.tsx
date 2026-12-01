"use client";

import { ArrowRight, Flame } from "lucide-react";
import { useEffect, useState } from "react";

export type ActiveUnitStatus =
  | "offline"
  | "connecting"
  | "sim"
  | "live"
  | "error";
export type ActiveUnitMode = "simulator" | "real";

type ActiveUnitCardProps = {
  robotId: string | null;
  mode: ActiveUnitMode;
  status: ActiveUnitStatus;
  lastTelemetryAt: number | null;
  battery?: number | null;
  onModeChange: (mode: ActiveUnitMode) => void;
};

const STATUS_LABELS: Record<ActiveUnitStatus, string> = {
  offline: "OFFLINE",
  connecting: "CONNECTING",
  sim: "SIM ACTIVE",
  live: "LIVE",
  error: "ERROR",
};

function formatRelativeTime(timestamp: number | null, now: number): string {
  if (timestamp === null) return "--";
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

export default function ActiveUnitCard({
  robotId,
  mode,
  status,
  lastTelemetryAt,
  battery,
  onModeChange,
}: ActiveUnitCardProps) {
  const [now, setNow] = useState(0);
  const isConnected = status === "sim" || status === "live";

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className={`active-unit-card status-${status}`}>
      <div className="active-unit-header">
        <span className="active-unit-icon" aria-hidden="true">
          <Flame size={19} />
        </span>
        <div className="active-unit-title">
          <span className="active-unit-label">ACTIVE UNIT</span>
          <strong title={robotId ?? undefined}>
            {robotId || "No robot connected"}
          </strong>
        </div>
        <span className="active-unit-status" role="status" aria-live="polite">
          <span className="active-unit-status-dot" aria-hidden="true" />
          {STATUS_LABELS[status]}
        </span>
      </div>

      {isConnected ? (
        <div className="active-unit-stats" aria-label="Connected unit details">
          <div className="active-unit-stat">
            <span>MODE</span>
            <strong>{mode === "simulator" ? "SIM" : "REAL"}</strong>
          </div>
          <div className="active-unit-stat">
            <span>LAST TELEMETRY</span>
            <strong>{formatRelativeTime(lastTelemetryAt, now)}</strong>
          </div>
          <div className="active-unit-stat">
            <span>BATTERY</span>
            <strong>{battery == null ? "--" : `${battery.toFixed(0)}%`}</strong>
          </div>
        </div>
      ) : (
        <div className={`active-unit-message ${robotId ? "has-robot-id" : ""}`}>
          {status === "offline" && !robotId ? (
            <>
              <span>Enter a Robot ID below and press ADD to start.</span>
              <ArrowRight size={15} aria-hidden="true" />
            </>
          ) : status === "connecting" ? (
            <span>Waiting for a connection and fresh telemetry.</span>
          ) : status === "error" ? (
            <span>Connection error. Check the robot and try again.</span>
          ) : (
            <span>Robot is offline. Waiting for telemetry.</span>
          )}
        </div>
      )}

      <div className="active-unit-mode" role="group" aria-label="Choose simulator or real robot">
        {([
          { id: "simulator", label: "Simulator" },
          { id: "real", label: "Real robot" },
        ] as const).map((option) => (
          <button
            key={option.id}
            type="button"
            className="active-unit-mode-option"
            aria-pressed={mode === option.id}
            onClick={() => onModeChange(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
