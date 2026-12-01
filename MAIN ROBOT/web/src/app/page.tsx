"use client";

import dynamic from "next/dynamic";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Activity,
  ChevronRight,
  Crosshair,
  Flame,
  LockKeyhole,
  LogOut,
  MapPin,
  Moon,
  Radio,
  ShieldAlert,
  Signal,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import ActiveUnitCard, {
  type ActiveUnitStatus,
} from "@/components/ActiveUnitCard";
import {
  type FormEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { io, type Socket } from "socket.io-client";
import type {
  ControlCommand,
  MissionAction,
  RobotMissionAck,
  RobotStatus,
  TelemetryUpdate,
} from "@/lib/protocol";

const GoogleMap = dynamic(() => import("@/components/google-map"), {
  ssr: false,
  loading: () => <div className="map-loading">Preparing 3D map…</div>,
});

const TELEMETRY_STALE_MS = 5000;
const TELEMETRY_UI_UPDATE_INTERVAL_MS = 250;
const MAX_EVENT_ENTRIES = 12;
const MAX_SIGNAL_HISTORY_ENTRIES = 50;
const DEFAULT_REAL_ROBOT_ID =
  process.env.NEXT_PUBLIC_REAL_ROBOT_ID?.trim() || "robot-1";
const THEME_STORAGE_KEY = "fireline-dashboard-theme";
const LEFT_SIDEBAR_STORAGE_KEY = "fireline-dashboard-left-sidebar-open";
const RIGHT_SIDEBAR_STORAGE_KEY = "fireline-dashboard-right-sidebar-open";

type MovementCommand = "FORWARD" | "BACKWARD" | "LEFT" | "RIGHT";
type RobotSelectionMode = "none" | "simulator" | "real";
type ConnectionPanelMode = "simulator" | "real";
type RobotMode = "manual" | "autopilot" | "unknown";
type RequestedMode = "manual" | "autopilot";
type DashboardTheme = "dark" | "light";
type EventKind = "system" | "telemetry" | "control" | "alert";
type DashboardEvent = {
  id: number;
  time: string;
  message: string;
  kind: EventKind;
  robotId?: string;
};
type SignalHistoryEntry = {
  id: number;
  robotId: string;
  time: string;
  direction: string;
  strength: number;
  sensorValue: number;
  robotLocation: string;
  simulated: boolean;
};
type CommandReport = {
  command: ControlCommand;
  status: "sent" | "accepted" | "rejected";
  updatedAt: number;
};
type MissionProgress = {
  commandId: string;
  robotId: string;
  action: MissionAction;
  status: "sent" | "accepted" | "completed" | "rejected";
  fireResponse: boolean;
  message?: string;
};
type SimulatorPanelState = {
  enabled: boolean;
  running: boolean;
  deviceId?: string;
  robotId?: string;
  fireActive?: boolean;
  message?: string;
};
type RealConnectionAttempt = {
  robotId: string;
  startedAt: number;
  receivedTelemetry: boolean;
  error: string | null;
};

const LEFT_SIDEBAR_CARDS = [
  { id: "fleet", label: "Robot fleet", icon: Radio },
  { id: "mode", label: "Operation mode", icon: Activity },
  { id: "manual", label: "Manual control", icon: ArrowUp },
  { id: "location", label: "Robot location and mission", icon: MapPin },
  { id: "emergency", label: "Emergency stop and activity", icon: ShieldAlert },
] as const;

const RIGHT_SIDEBAR_CARDS = [
  { id: "signal", label: "Signal monitor", icon: Signal },
  { id: "history", label: "Fire signal history", icon: Flame },
  { id: "fire-location", label: "Fire location", icon: MapPin },
  { id: "pump", label: "Water pump", icon: Activity },
  { id: "health", label: "Live data and system health", icon: Wifi },
] as const;

function formatCoordinate(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : value.toFixed(6);
}

function distanceMeters(
  first: { latitude: number; longitude: number },
  second: { latitude: number; longitude: number },
): number {
  const radians = Math.PI / 180;
  const latitudeDelta = (second.latitude - first.latitude) * radians;
  const longitudeDelta = (second.longitude - first.longitude) * radians;
  const meanLatitude = ((first.latitude + second.latitude) / 2) * radians;
  return Math.hypot(
    latitudeDelta * 6_371_000,
    longitudeDelta * 6_371_000 * Math.cos(meanLatitude),
  );
}

function formatElapsedDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}h ${String(minutes).padStart(2, "0")}m`
    : `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getFireSignalStatus(telemetry: TelemetryUpdate | null) {
  if (!telemetry) {
    return {
      direction: "NO DATA",
      strength: 0,
      level: "WAITING",
      detected: false,
      sensors: { left: 0, front: 0, right: 0 },
    };
  }

  const readings = [
    ["LEFT", telemetry.sensors.left],
    ["FRONT", telemetry.sensors.front],
    ["RIGHT", telemetry.sensors.right],
  ] as const;
  const [direction, strongest] = readings.reduce((strongestReading, reading) =>
    reading[1] < strongestReading[1] ? reading : strongestReading,
  );
  const strength = Math.max(0, Math.min(100, ((4095 - strongest) / 4095) * 100));
  const detected = strength >= 25;

  return {
    direction: detected ? direction : "CLEAR",
    strength,
    level: strength < 25 ? "WEAK" : strength >= 70 ? "HIGH" : "MEDIUM",
    detected,
    sensors: {
      left: Math.max(0, Math.min(100, ((4095 - telemetry.sensors.left) / 4095) * 100)),
      front: Math.max(0, Math.min(100, ((4095 - telemetry.sensors.front) / 4095) * 100)),
      right: Math.max(0, Math.min(100, ((4095 - telemetry.sensors.right) / 4095) * 100)),
    },
  };
}

function playFireSignalTone(context: AudioContext): void {
  const tones = [
    { frequency: 880, offset: 0 },
    { frequency: 1174, offset: 0.16 },
  ];
  for (const tone of tones) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const startAt = context.currentTime + tone.offset;
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(tone.frequency, startAt);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(0.12, startAt + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.14);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(startAt);
    oscillator.stop(startAt + 0.15);
  }
}

function getRobotMode(mode: string | undefined): RobotMode {
  const normalized = mode?.toLowerCase().replace(/[\s_-]/g, "") ?? "";
  if (["auto", "autopilot", "autonomous", "automatic"].some((value) => normalized.startsWith(value))) {
    return "autopilot";
  }
  if (normalized.startsWith("manual")) return "manual";
  return "unknown";
}

function getControlServerConfig(): {
  url: string;
  path: string;
  addTrailingSlash: boolean;
} {
  const configuredUrl = process.env.NEXT_PUBLIC_CONTROL_SERVER_URL?.trim();
  return configuredUrl
    ? { url: configuredUrl, path: "/socket.io", addTrailingSlash: true }
    : {
        url: window.location.origin,
        path: "/control-socket.io/relay",
        addTrailingSlash: false,
      };
}

export default function Home() {
  const [token, setToken] = useState("");
  const [storedToken, setStoredToken] = useState<string | null>(null);
  const [socket, setSocket] = useState<Socket | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const [connected, setConnected] = useState(false);
  const [robotStatuses, setRobotStatuses] = useState<RobotStatus[]>([]);
  const [telemetryByRobot, setTelemetryByRobot] = useState<
    Record<string, TelemetryUpdate>
  >({});
  const [selectedRobotId, setSelectedRobotId] = useState("");
  const [robotIdInput, setRobotIdInput] = useState(DEFAULT_REAL_ROBOT_ID);
  const [connectionPanelMode, setConnectionPanelMode] =
    useState<ConnectionPanelMode>("real");
  const [deviceTokenConfiguredByRobot, setDeviceTokenConfiguredByRobot] =
    useState<Record<string, boolean>>({});
  const [controlEndpoint, setControlEndpoint] = useState({
    host: "Same-origin",
    port: "default",
    useTls: false,
  });
  const [setupValuesCopied, setSetupValuesCopied] = useState(false);
  const [robotSelectionMode, setRobotSelectionMode] =
    useState<RobotSelectionMode>("none");
  const [realConnectionAttempt, setRealConnectionAttempt] =
    useState<RealConnectionAttempt | null>(null);
  const [robotIdMasked, setRobotIdMasked] = useState(false);
  const [savedRobotIds, setSavedRobotIds] = useState<string[]>([]);
  const [robotIdsLoaded, setRobotIdsLoaded] = useState(false);
  const [locationName, setLocationName] = useState("Waiting for GPS location");
  const [hasControl, setHasControl] = useState(false);
  const [controlOccupied, setControlOccupied] = useState(false);
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(Date.now());
  const [modeRequest, setModeRequest] = useState<RequestedMode | null>(null);
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [sidebarPreferencesLoaded, setSidebarPreferencesLoaded] = useState(false);
  const [theme, setTheme] = useState<DashboardTheme>("dark");
  const [themeLoaded, setThemeLoaded] = useState(false);
  const [mapControlsVisible, setMapControlsVisible] = useState(true);
  const [events, setEvents] = useState<DashboardEvent[]>([]);
  const [signalHistory, setSignalHistory] = useState<SignalHistoryEntry[]>([]);
  const [commandStatusByRobot, setCommandStatusByRobot] = useState<
    Record<string, CommandReport>
  >({});
  const [missionProgress, setMissionProgress] = useState<MissionProgress | null>(null);
  const [simulatorState, setSimulatorState] = useState<SimulatorPanelState>({
    enabled: false,
    running: false,
  });
  const [simulatorDialogOpen, setSimulatorDialogOpen] = useState(false);
  const [simulatorDeviceId, setSimulatorDeviceId] = useState("");
  const [simulatorRobotId, setSimulatorRobotId] = useState("");
  const [fireSignalCountsByRobot, setFireSignalCountsByRobot] = useState<
    Record<string, number>
  >({});
  const [leftCards, setLeftCards] = useState<string[]>(
    LEFT_SIDEBAR_CARDS.map(({ id }) => id),
  );
  const [rightCards, setRightCards] = useState<string[]>(
    RIGHT_SIDEBAR_CARDS.map(({ id }) => id),
  );
  const [fireSignalSoundEnabled, setFireSignalSoundEnabled] = useState(true);
  const eventSequenceRef = useRef(0);
  const signalHistorySequenceRef = useRef(0);
  const pumpStartedAtByRobotRef = useRef(new Map<string, number>());
  const fireSignalSoundEnabledRef = useRef(true);
  fireSignalSoundEnabledRef.current = fireSignalSoundEnabled;
  const audioContextRef = useRef<AudioContext | null>(null);
  const previousTelemetryRef = useRef(new Map<string, TelemetryUpdate>());
  const loggedFirstTelemetryRef = useRef(new Set<string>());
  const loggedRealOnlineRef = useRef(false);
  const robotSelectionModeRef = useRef(robotSelectionMode);
  const selectedRobotIdRef = useRef(selectedRobotId);
  robotSelectionModeRef.current = robotSelectionMode;
  selectedRobotIdRef.current = selectedRobotId;
  const lastTelemetryUiUpdateAtRef = useRef(new Map<string, number>());
  const previousRobotConnectedRef = useRef(new Map<string, boolean>());
  const previousFireDetectedRef = useRef(new Map<string, boolean>());
  const activeMovement = useRef<MovementCommand | null>(null);
  const activeMovementRobotId = useRef<string | null>(null);
  const movementHeartbeat = useRef<number | null>(null);
  const missionHeartbeat = useRef<number | null>(null);
  const activeMissionRef = useRef<MissionProgress | null>(null);
  const sendMissionActionRef = useRef<
    ((action: MissionAction, robotId: string, fireResponse?: boolean, target?: { latitude: number; longitude: number }) => void) | null
  >(null);
  const modeRequestTimeout = useRef<number | null>(null);
  const telemetry = telemetryByRobot[selectedRobotId] ?? null;
  const selectedTelemetryRef = useRef<TelemetryUpdate | null>(telemetry);
  selectedTelemetryRef.current = telemetry;
  const selectedRobotStatus = robotStatuses.find(
    (status) => status.robotId === selectedRobotId,
  );
  const activeRobotCount = robotStatuses.filter((status) => status.connected).length;
  const telemetryFresh =
    !!telemetry && now - telemetry.receivedAt <= TELEMETRY_STALE_MS;
  const robotOnline = !!selectedRobotStatus?.connected && telemetryFresh;
  const connectionPanelStatus =
    !connected || (connectionPanelMode === "simulator" && !simulatorState.enabled)
      ? "Offline"
      : connectionPanelMode === "real"
        ? robotSelectionMode === "real" && robotOnline
          ? "Connected"
          : "Waiting"
        : robotSelectionMode === "simulator" &&
            simulatorState.running &&
            robotOnline
          ? "Connected"
          : "Waiting";
  const deviceTokenConfigured =
    deviceTokenConfiguredByRobot[robotIdInput.trim()] ?? null;
  const robotCardStatus =
    robotSelectionMode === "none"
      ? "No robot connected"
      : robotSelectionMode === "simulator"
        ? robotOnline
          ? "Simulator online"
          : simulatorState.message &&
              !simulatorState.message.startsWith("Starting")
            ? `Error: ${simulatorState.message}`
            : "Starting simulator…"
        : robotOnline
          ? "Online"
          : realConnectionAttempt?.error
            ? `Error: ${realConnectionAttempt.error}`
            : realConnectionAttempt?.receivedTelemetry ||
                (realConnectionAttempt &&
                  now - realConnectionAttempt.startedAt > TELEMETRY_STALE_MS)
              ? "Offline"
              : "Connecting…";
  const activeUnitStatus: ActiveUnitStatus =
    robotCardStatus.startsWith("Error:") ||
    (robotSelectionMode === "real" && !!realConnectionAttempt?.error)
      ? "error"
      : robotOnline
        ? robotSelectionMode === "simulator" ? "sim" : "live"
        : robotCardStatus === "Connecting…" || robotCardStatus.startsWith("Starting")
          ? "connecting"
          : "offline";
  const robotMode = getRobotMode(telemetry?.mode);
  const fireSignal = getFireSignalStatus(telemetryFresh ? telemetry : null);
  const fireSignalCount = fireSignalCountsByRobot[selectedRobotId] ?? 0;
  const selectedEvents = events.filter(
    (entry) => !entry.robotId || entry.robotId === selectedRobotId,
  );
  const selectedCommandStatus = commandStatusByRobot[selectedRobotId];
  const selectedMission = missionProgress?.robotId === selectedRobotId
    ? missionProgress
    : null;
  const pumpStartedAt = pumpStartedAtByRobotRef.current.get(selectedRobotId);
  const selectedSignalHistory = signalHistory.filter(
    (entry) => entry.robotId === selectedRobotId,
  );
  const gpsAvailable =
    telemetry?.gps.latitude !== null &&
    telemetry?.gps.latitude !== undefined &&
    telemetry?.gps.longitude !== null &&
    telemetry?.gps.longitude !== undefined;
  const fireLocation = telemetry?.fireLocation ?? null;
  const distanceToFire =
    gpsAvailable && fireLocation && telemetry?.gps.latitude !== null &&
    telemetry?.gps.latitude !== undefined && telemetry?.gps.longitude !== null &&
    telemetry?.gps.longitude !== undefined
      ? distanceMeters(
          {
            latitude: telemetry.gps.latitude,
            longitude: telemetry.gps.longitude,
          },
          fireLocation,
        )
      : null;
  const canRespondToFire =
    hasControl &&
    robotOnline &&
    telemetry?.fireDetected === true &&
    fireLocation !== null &&
    gpsAvailable;
  const sweepDuration = fireSignal.detected
    ? Math.max(1.2, 3.6 - (fireSignal.strength / 100) * 2)
    : 4.8;
  const radarStyle = {
    "--sweep-duration": `${sweepDuration}s`,
    "--radar-glow": fireSignal.detected
      ? "rgba(239, 134, 82, .24)"
      : "rgba(91, 171, 128, .10)",
  } as CSSProperties;
  const lastSeen =
    robotSelectionMode === "none"
      ? "--"
      : !telemetry
        ? "No telemetry received"
      : `${Math.max(0, Math.floor((now - telemetry.receivedAt) / 1000))}s ago`;

  useEffect(() => {
    try {
      const configuredUrl = process.env.NEXT_PUBLIC_CONTROL_SERVER_URL?.trim();
      const endpoint = new URL(
        configuredUrl || window.location.origin,
        window.location.origin,
      );
      const useTls = endpoint.protocol === "https:" || endpoint.protocol === "wss:";
      setControlEndpoint({
        host: endpoint.hostname,
        port: endpoint.port || (useTls ? "443" : "80"),
        useTls,
      });
    } catch (error: unknown) {
      console.error("Invalid NEXT_PUBLIC_CONTROL_SERVER_URL.", error);
      setMessage("The control-server URL is invalid. Check NEXT_PUBLIC_CONTROL_SERVER_URL.");
    }
  }, []);

  useEffect(() => {
    const robotId = robotIdInput.trim();
    if (
      !connected ||
      !socket ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(robotId)
    ) {
      return;
    }
    socket.emit("robot:configuration:request", { robotId });
  }, [connected, robotIdInput, socket]);

  const addEvent = useCallback((message: string, kind: EventKind, robotId?: string) => {
    const time = new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const id = ++eventSequenceRef.current;
    setEvents((current) =>
      [{ id, time, message, kind, robotId }, ...current].slice(0, MAX_EVENT_ENTRIES),
    );
  }, []);

  const toggleCard = (
    cardId: string,
    setOpenCards: (update: (current: string[]) => string[]) => void,
  ) => {
    setOpenCards((current) =>
      current.includes(cardId)
        ? current.filter((id) => id !== cardId)
        : [...current, cardId],
    );
  };

  const getAudioContext = useCallback(() => {
    if (typeof window.AudioContext !== "function") {
      console.error("Web Audio API is unavailable; fire signal sound cannot play.");
      return null;
    }
    if (!audioContextRef.current || audioContextRef.current.state === "closed") {
      audioContextRef.current = new window.AudioContext();
    }
    return audioContextRef.current;
  }, []);

  const resumeFireSignalAudio = useCallback(() => {
    if (!fireSignalSoundEnabledRef.current) return;
    try {
      const context = getAudioContext();
      if (context && context.state !== "running") {
        void context.resume().catch((error: unknown) => {
          console.error("Unable to enable fire signal notification audio.", error);
        });
      }
    } catch (error: unknown) {
      console.error("Unable to enable fire signal notification audio.", error);
    }
  }, [getAudioContext]);

  const playFireSignalSound = useCallback(() => {
    if (!fireSignalSoundEnabledRef.current) return;
    try {
      const context = getAudioContext();
      if (!context) return;
      if (context.state === "running") {
        playFireSignalTone(context);
      } else {
        void context.resume()
          .then(() => playFireSignalTone(context))
          .catch((error: unknown) => {
            console.error("Unable to play fire signal notification audio.", error);
          });
      }
    } catch (error: unknown) {
      console.error("Unable to play fire signal notification audio.", error);
    }
  }, [getAudioContext]);

  useEffect(() => {
    setStoredToken(window.sessionStorage.getItem("fireline-dashboard-token"));
    window.localStorage.removeItem("fireline-selected-robot-id-v2");
    const savedRobotIds = (window.localStorage.getItem("fireline-robot-ids") ?? "")
      .split(",")
      .filter((robotId) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(robotId));
    setSavedRobotIds(savedRobotIds);
    setRobotIdsLoaded(true);
  }, []);

  useEffect(() => {
    const isMobile = window.matchMedia("(max-width: 767px)").matches;
    const storedLeft = window.localStorage.getItem(LEFT_SIDEBAR_STORAGE_KEY);
    const storedRight = window.localStorage.getItem(RIGHT_SIDEBAR_STORAGE_KEY);
    setLeftOpen(storedLeft === null ? !isMobile : storedLeft === "true");
    setRightOpen(storedRight === null ? !isMobile : storedRight === "true");
    setSidebarPreferencesLoaded(true);
  }, []);

  useEffect(() => {
    if (!sidebarPreferencesLoaded) return;
    window.localStorage.setItem(LEFT_SIDEBAR_STORAGE_KEY, String(leftOpen));
    window.localStorage.setItem(RIGHT_SIDEBAR_STORAGE_KEY, String(rightOpen));
    window.dispatchEvent(new Event("resize"));
  }, [leftOpen, rightOpen, sidebarPreferencesLoaded]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true'], [role='textbox']")
      ) return;
      if (event.key === "[") {
        event.preventDefault();
        setLeftOpen((open) => !open);
      } else if (event.key === "]") {
        event.preventDefault();
        setRightOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (robotIdsLoaded) {
      window.localStorage.setItem("fireline-robot-ids", savedRobotIds.join(","));
    }
  }, [robotIdsLoaded, savedRobotIds]);

  useEffect(() => {
    setTheme("dark");
    setThemeLoaded(true);
  }, []);

  useEffect(() => {
    if (themeLoaded) {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    }
  }, [theme, themeLoaded]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    let busy = false;
    let lastLookup: { latitude: number; longitude: number } | null = null;
    let controller: AbortController | null = null;

    const reverseGeocode = async () => {
      const current = selectedTelemetryRef.current;
      const latitude = current?.gps.latitude;
      const longitude = current?.gps.longitude;
      if (typeof latitude !== "number" || typeof longitude !== "number") {
        setLocationName("Waiting for GPS location");
        return;
      }

      const distanceFromLastLookup = lastLookup
        ? Math.hypot(
            (latitude - lastLookup.latitude) * 111_320,
            (longitude - lastLookup.longitude) *
              111_320 *
              Math.cos((latitude * Math.PI) / 180),
          )
        : Number.POSITIVE_INFINITY;
      if (busy || distanceFromLastLookup < 250) return;

      busy = true;
      lastLookup = { latitude, longitude };
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 7000);
      try {
        const response = await fetch(
          `https://photon.komoot.io/reverse?lon=${longitude}&lat=${latitude}&limit=1`,
          {
            headers: { Accept: "application/json" },
            signal: controller.signal,
          },
        );
        if (!response.ok) throw new Error(`Reverse geocoding returned HTTP ${response.status}.`);

        const payload = asRecord(await response.json());
        const features = payload?.features;
        const firstFeature = Array.isArray(features) ? asRecord(features[0]) : null;
        const properties = asRecord(firstFeature?.properties);
        const labelParts = [
          properties?.name,
          properties?.locality,
          properties?.city,
          properties?.state,
          properties?.country,
        ].filter((part): part is string => typeof part === "string" && part.length > 0);
        if (active) {
          setLocationName([...new Set(labelParts)].join(", ") || "Location name unavailable");
        }
      } catch (error: unknown) {
        if (active && !(error instanceof DOMException && error.name === "AbortError")) {
          console.error("Unable to resolve the selected robot location.", error);
          setLocationName("Location lookup unavailable");
        }
      } finally {
        window.clearTimeout(timeout);
        busy = false;
      }
    };

    setLocationName("Resolving robot location…");
    void reverseGeocode();
    const interval = window.setInterval(() => void reverseGeocode(), 5000);
    return () => {
      active = false;
      window.clearInterval(interval);
      controller?.abort();
    };
  }, [selectedRobotId]);

  useEffect(() => {
    if (modeRequest && robotMode === modeRequest) {
      setModeRequest(null);
      setMessage("");
      if (modeRequestTimeout.current !== null) {
        window.clearTimeout(modeRequestTimeout.current);
        modeRequestTimeout.current = null;
      }
    }
  }, [modeRequest, robotMode]);

  const reportCommand = useCallback((robotId: string, command: ControlCommand) => {
    socketRef.current?.emit("control:command", { robotId, command });
    setCommandStatusByRobot((current) => ({
      ...current,
      [robotId]: { command, status: "sent", updatedAt: Date.now() },
    }));
    addEvent(`${robotId} command sent: ${command}`, "control", robotId);
  }, [addEvent]);

  const sendMissionAction = useCallback((
    action: MissionAction,
    robotId: string,
    fireResponse = false,
    target?: { latitude: number; longitude: number },
  ) => {
    const connection = socketRef.current;
    if (!connection?.connected) {
      setMessage("Dashboard is disconnected from the control server.");
      return;
    }
    if (action !== "stop" && action !== "stop_pump" && !hasControl) {
      setMessage("Claim operator control before sending mission commands.");
      return;
    }
    if (action !== "stop" && action !== "stop_pump" && !robotOnline) {
      setMessage("A live robot connection and telemetry are required for mission commands.");
      return;
    }
    if (action === "goto_waypoint" && !target) {
      setMessage("A confirmed fire GPS location is required to send a waypoint.");
      return;
    }
    if (action === "start_pump" && (!telemetry?.fireDetected || !telemetry.fireLocation)) {
      setMessage("The robot must report an active fire location before the pump can start.");
      return;
    }

    const commandId = crypto.randomUUID();
    const progress: MissionProgress = {
      commandId,
      robotId,
      action,
      status: "sent",
      fireResponse,
    };
    const request = {
      command_id: commandId,
      robot_id: robotId,
      action,
      ...(action === "goto_waypoint" && target
        ? {
            target_lat: target.latitude,
            target_lng: target.longitude,
            max_speed: 0.3,
          }
        : {}),
      ...(action === "return_home" ? { max_speed: 0.3 } : {}),
    };
    activeMissionRef.current = progress;
    setMissionProgress(progress);
    connection.emit("control:mission", request);
    addEvent(`${robotId} mission command sent: ${action}`, "control", robotId);
  }, [addEvent, hasControl, robotOnline, telemetry]);
  sendMissionActionRef.current = sendMissionAction;

  useEffect(() => {
    const mission = missionProgress;
    if (
      !mission ||
      (mission.action !== "goto_waypoint" &&
        mission.action !== "return_home" &&
        mission.action !== "start_pump") ||
      (mission.status !== "sent" && mission.status !== "accepted")
    ) {
      if (missionHeartbeat.current !== null) {
        window.clearInterval(missionHeartbeat.current);
        missionHeartbeat.current = null;
      }
      return;
    }

    const heartbeat = () => {
      socketRef.current?.emit("control:mission:heartbeat", {
        robot_id: mission.robotId,
        command_id: mission.commandId,
      });
    };
    heartbeat();
    missionHeartbeat.current = window.setInterval(heartbeat, 1000);
    return () => {
      if (missionHeartbeat.current !== null) {
        window.clearInterval(missionHeartbeat.current);
        missionHeartbeat.current = null;
      }
    };
  }, [missionProgress]);

  const stopMovement = useCallback((sendStop = true) => {
    if (movementHeartbeat.current !== null) {
      window.clearInterval(movementHeartbeat.current);
      movementHeartbeat.current = null;
    }
    const robotId = activeMovementRobotId.current;
    if (activeMovement.current && robotId) {
      activeMovement.current = null;
      activeMovementRobotId.current = null;
      if (sendStop) {
        reportCommand(robotId, "STOP");
      }
    }
  }, [reportCommand]);

  useEffect(() => {
    if (!storedToken) return;

    const { url: serverUrl, path, addTrailingSlash } = getControlServerConfig();
    const connection = io(serverUrl, {
      auth: { token: storedToken },
      path,
      addTrailingSlash,
      transports: ["polling", "websocket"],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 5000,
      randomizationFactor: 0.5,
      timeout: 5000,
    });
    socketRef.current = connection;
    setSocket(connection);
    const onReconnectAttempt = (attempt: number) => {
      setMessage(`Reconnecting to control server (attempt ${attempt})…`);
    };
    const onReconnect = () => setMessage("");
    connection.io.on("reconnect_attempt", onReconnectAttempt);
    connection.io.on("reconnect", onReconnect);

    connection.on("connect", () => {
      console.info(`[robot] control server connected at ${serverUrl}${path}`);
      setConnected(true);
      setMessage("");
      addEvent("Control server connected", "system");
    });
    connection.on("disconnect", (reason) => {
      if (robotSelectionModeRef.current === "real") {
        console.warn(`[robot] close: control-server connection ended (${reason})`);
      }
      setConnected(false);
      setHasControl(false);
      if (activeMissionRef.current) {
        const interrupted = {
          ...activeMissionRef.current,
          status: "rejected" as const,
          message: "Connection lost; server requested a stop.",
        };
        activeMissionRef.current = null;
        setMissionProgress(interrupted);
      }
      if (reason !== "io client disconnect") {
        addEvent(`Control server disconnected (${reason})`, "alert");
      }
      setRobotStatuses([]);
      setTelemetryByRobot({});
      setModeRequest(null);
      if (modeRequestTimeout.current !== null) {
        window.clearTimeout(modeRequestTimeout.current);
        modeRequestTimeout.current = null;
      }
      stopMovement(false);
      if (reason === "io server disconnect") connection.connect();
      if (reason !== "io client disconnect") {
        setMessage("Control-server connection lost. The dashboard will reconnect automatically.");
      }
    });
    connection.on("connect_error", (error: Error) => {
      console.error(`[robot] error: control-server connection failed: ${error.message}`);
      if (robotSelectionModeRef.current === "real") {
        setRealConnectionAttempt((current) =>
          current?.robotId === selectedRobotIdRef.current
            ? { ...current, error: `Control server connection failed: ${error.message}` }
            : current,
        );
      }
      setConnected(false);
      setHasControl(false);
      addEvent("Control server connection failed", "alert");
      setModeRequest(null);
      if (modeRequestTimeout.current !== null) {
        window.clearTimeout(modeRequestTimeout.current);
        modeRequestTimeout.current = null;
      }
      if (error.message.toLowerCase().includes("authentication failed")) {
        connection.io.opts.reconnection = false;
        window.sessionStorage.removeItem("fireline-dashboard-token");
        setMessage("Dashboard token rejected. Sign in with the current DASHBOARD_TOKEN from .env.");
        setStoredToken(null);
      } else {
        setMessage(
          `Cannot connect to ${serverUrl}. Check that the server is running, its HOST/CORS settings allow this dashboard, and the URL is reachable.`,
        );
      }
    });
    connection.on("control:granted", () => {
      setHasControl(true);
      setMessage("");
      addEvent("Operator control granted", "system");
    });
    connection.on("control:revoked", () => {
      setHasControl(false);
      if (activeMissionRef.current) {
        activeMissionRef.current = null;
        setMissionProgress((current) => current
          ? { ...current, status: "rejected", message: "Control released; mission stopped." }
          : null);
      }
      addEvent("Operator control released", "alert");
      stopMovement(false);
    });
    connection.on("control:state", (state: { occupied: boolean }) =>
      setControlOccupied(state.occupied),
    );
    connection.on("control:error", (error: { message: string; robotId?: string }) => {
      setMessage(error.message);
      const robotId = error.robotId;
      const activeMission = activeMissionRef.current;
      if (activeMission && (!robotId || robotId === activeMission.robotId)) {
        activeMissionRef.current = null;
        setMissionProgress({
          ...activeMission,
          status: "rejected",
          message: error.message,
        });
      }
      if (robotId) {
        setCommandStatusByRobot((current) => {
          const previous = current[robotId];
          return previous
            ? {
                ...current,
                [robotId]: {
                  ...previous,
                  status: "rejected",
                  updatedAt: Date.now(),
                },
              }
            : current;
        });
      }
      addEvent(`Control error: ${error.message}`, "alert", robotId);
    });
    connection.on(
      "control:ack",
      (ack: { robotId: string; command: ControlCommand; accepted: boolean }) => {
        setCommandStatusByRobot((current) => ({
          ...current,
          [ack.robotId]: {
            command: ack.command,
            status: ack.accepted ? "accepted" : "rejected",
            updatedAt: Date.now(),
          },
        }));
        addEvent(
          `${ack.command} ${ack.accepted ? "accepted by control relay" : "rejected by control relay"}`,
          ack.accepted ? "control" : "alert",
          ack.robotId,
        );
      },
    );
    connection.on("control:mission:ack", (ack: RobotMissionAck) => {
      const current = activeMissionRef.current;
      if (
        !current ||
        current.commandId !== ack.command_id ||
        current.robotId !== ack.robot_id
      ) {
        return;
      }

      const updated: MissionProgress = {
        ...current,
        status: ack.status,
        ...(ack.message ? { message: ack.message } : {}),
      };
      setMissionProgress(updated);
      addEvent(
        `${ack.robot_id} mission ${current.action}: ${ack.status}${ack.message ? ` · ${ack.message}` : ""}`,
        ack.status === "rejected" ? "alert" : "control",
        ack.robot_id,
      );

      if (ack.status === "accepted") {
        activeMissionRef.current = updated;
      } else if (
        ack.status === "completed" &&
        current.action === "goto_waypoint" &&
        current.fireResponse
      ) {
        activeMissionRef.current = null;
        sendMissionActionRef.current?.("start_pump", current.robotId);
      } else {
        activeMissionRef.current = null;
      }
    });
    connection.on("control:notice", (notice: { message: string }) => {
      setMessage(notice.message);
      addEvent(notice.message, "system");
    });
    connection.on("simulator:state", (state: SimulatorPanelState) => {
      setSimulatorState(state);
      if (state.message) setMessage(state.message);
    });
    connection.on(
      "robot:configuration",
      (configuration: { robotId: string; deviceTokenConfigured: boolean }) => {
        setDeviceTokenConfiguredByRobot((current) => ({
          ...current,
          [configuration.robotId]: configuration.deviceTokenConfigured,
        }));
      },
    );
    connection.on("robots:status", (statuses: RobotStatus[]) => {
      const currentConnections = new Map(
        statuses.map((status) => [status.robotId, status.connected]),
      );
      for (const status of statuses) {
        const previousConnected = previousRobotConnectedRef.current.get(status.robotId);
        if (previousConnected !== status.connected) {
          addEvent(
            `${status.robotId} ${status.connected ? "connected" : "disconnected"}`,
            status.connected ? "system" : "alert",
            status.robotId,
          );
        }
      }
      for (const [robotId, wasConnected] of previousRobotConnectedRef.current) {
        if (wasConnected && !currentConnections.has(robotId)) {
          addEvent(`${robotId} disconnected`, "alert", robotId);
        }
      }
      previousRobotConnectedRef.current = currentConnections;
      setRobotStatuses(statuses);
      setTelemetryByRobot((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([robotId]) =>
            currentConnections.has(robotId),
          ),
        ),
      );
    });
    connection.on("telemetry:update", (update: TelemetryUpdate) => {
      if (
        robotSelectionModeRef.current === "real" &&
        selectedRobotIdRef.current === update.robotId
      ) {
        setRealConnectionAttempt((current) =>
          current?.robotId === update.robotId &&
          (!current.receivedTelemetry || current.error)
            ? { ...current, receivedTelemetry: true, error: null }
            : current,
        );
        if (!loggedFirstTelemetryRef.current.has(update.robotId)) {
          loggedFirstTelemetryRef.current.add(update.robotId);
          console.info(`[robot] first telemetry received for ${update.robotId}`);
        }
      }
      const previous = previousTelemetryRef.current.get(update.robotId);
      const previousDetected =
        previousFireDetectedRef.current.get(update.robotId) ?? false;
      const detected = Math.min(
        update.sensors.left,
        update.sensors.front,
        update.sensors.right,
      ) <= 3071;
      const hasGpsFix =
        update.gps.latitude !== null &&
        update.gps.longitude !== null;
      if (!previous) {
        addEvent(
          `${update.simulated ? "Simulator" : "Robot"} telemetry stream started`,
          "telemetry",
          update.robotId,
        );
        if (update.pump) addEvent("Water pump is on; activation time unavailable", "telemetry", update.robotId);
        if (update.mode) addEvent(`Robot mode: ${update.mode}`, "telemetry", update.robotId);
        if (update.movement) addEvent(`Movement state: ${update.movement}`, "telemetry", update.robotId);
        if (detected) addEvent("Flame sensor signal detected", "alert", update.robotId);
        if (hasGpsFix) addEvent("GPS fix acquired", "telemetry", update.robotId);
      } else {
        if (previous.pump !== update.pump) {
          if (update.pump) {
            pumpStartedAtByRobotRef.current.set(update.robotId, update.receivedAt);
          } else {
            pumpStartedAtByRobotRef.current.delete(update.robotId);
          }
          addEvent(`Water pump ${update.pump ? "turned on" : "turned off"}`, "telemetry", update.robotId);
        }
        if (previous.mode !== update.mode) {
          addEvent(`Robot mode changed to ${update.mode}`, "telemetry", update.robotId);
        }
        if (previous.movement !== update.movement && update.movement) {
          addEvent(`Movement state: ${update.movement}`, "telemetry", update.robotId);
        }
        if (detected !== previousDetected) {
          addEvent(
            detected ? "Flame sensor signal detected" : "Flame sensor signal cleared",
            detected ? "alert" : "telemetry",
            update.robotId,
          );
        }
        const hadGpsFix =
          previous.gps.latitude !== null &&
          previous.gps.longitude !== null;
        if (hasGpsFix !== hadGpsFix) {
          addEvent(hasGpsFix ? "GPS fix acquired" : "GPS fix lost", "telemetry", update.robotId);
        }
      }
      if (detected && !previousDetected) {
        playFireSignalSound();
        setFireSignalCountsByRobot((current) => ({
          ...current,
          [update.robotId]: (current[update.robotId] ?? 0) + 1,
        }));
        const signal = getFireSignalStatus(update);
        const sensorValue = Math.min(
          update.sensors.left,
          update.sensors.front,
          update.sensors.right,
        );
        const historyEntry: SignalHistoryEntry = {
          id: ++signalHistorySequenceRef.current,
          robotId: update.robotId,
          time: new Date(update.receivedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          }),
          direction: signal.direction,
          strength: Math.round(signal.strength),
          sensorValue,
          robotLocation: hasGpsFix
            ? `${formatCoordinate(update.gps.latitude)}, ${formatCoordinate(update.gps.longitude)}`
            : "No robot GPS fix",
          simulated: update.simulated === true,
        };
        setSignalHistory((current) =>
          [historyEntry, ...current].slice(0, MAX_SIGNAL_HISTORY_ENTRIES),
        );
      }
      previousFireDetectedRef.current.set(update.robotId, detected);
      previousTelemetryRef.current.set(update.robotId, update);
      const lastUiUpdateAt =
        lastTelemetryUiUpdateAtRef.current.get(update.robotId) ?? 0;
      if (
        update.receivedAt - lastUiUpdateAt >=
        TELEMETRY_UI_UPDATE_INTERVAL_MS
      ) {
        lastTelemetryUiUpdateAtRef.current.set(update.robotId, update.receivedAt);
        setTelemetryByRobot((current) => ({
          ...current,
          [update.robotId]: update,
        }));
      }
    });
    connection.on("telemetry:error", (error: { message: string }) => {
      setMessage(error.message);
      addEvent(`Telemetry error: ${error.message}`, "alert");
    });

    return () => {
      stopMovement(false);
      if (modeRequestTimeout.current !== null) {
        window.clearTimeout(modeRequestTimeout.current);
        modeRequestTimeout.current = null;
      }
      socketRef.current = null;
      connection.io.off("reconnect_attempt", onReconnectAttempt);
      connection.io.off("reconnect", onReconnect);
      connection.disconnect();
    };
  }, [addEvent, playFireSignalSound, storedToken, stopMovement]);

  useEffect(() => {
    if (robotSelectionMode !== "real" || !selectedRobotId) return;
    const robotId = selectedRobotId;
    const { url, path } = getControlServerConfig();
    console.info(`[robot] connecting to ${url}${path} for Robot ID ${robotId}`);

    const requestStatus = () => {
      if (!socket?.connected) {
        console.warn(`[robot] error: control server is unavailable for ${robotId}`);
        return;
      }
      console.info(`[robot] retrying status check for ${robotId}`);
      socket.emit("robots:status:request");
    };
    requestStatus();
    const retryTimer = window.setInterval(requestStatus, 3000);
    return () => {
      window.clearInterval(retryTimer);
      console.info(`[robot] close: stopped monitoring ${robotId}`);
    };
  }, [robotSelectionMode, selectedRobotId, socket]);

  useEffect(() => {
    if (
      robotSelectionMode !== "real" ||
      !selectedRobotId ||
      realConnectionAttempt?.robotId !== selectedRobotId ||
      realConnectionAttempt.receivedTelemetry ||
      realConnectionAttempt.error
    ) {
      return;
    }

    const attempt = realConnectionAttempt;
    const timeout = window.setTimeout(() => {
      setRealConnectionAttempt((current) => {
        if (
          !current ||
          current.robotId !== selectedRobotId ||
          current.receivedTelemetry ||
          current.error
        ) {
          return current;
        }
        const reason =
          `Timed out after 10s waiting for telemetry from ${selectedRobotId}; check the device token, Robot ID, and public server URL.`;
        console.error(`[robot] error: ${reason}`);
        return { ...current, error: reason };
      });
    }, Math.max(0, 10_000 - (Date.now() - attempt.startedAt)));
    return () => window.clearTimeout(timeout);
  }, [realConnectionAttempt, robotSelectionMode, selectedRobotId]);

  useEffect(() => {
    if (robotSelectionMode !== "real") {
      loggedRealOnlineRef.current = false;
      return;
    }
    if (robotOnline && !loggedRealOnlineRef.current) {
      loggedRealOnlineRef.current = true;
      console.info(`[robot] online: fresh telemetry from ${selectedRobotId}`);
    } else if (!robotOnline && loggedRealOnlineRef.current) {
      loggedRealOnlineRef.current = false;
      console.warn(`[robot] close: telemetry from ${selectedRobotId} is older than 5s`);
    }
  }, [robotOnline, robotSelectionMode, selectedRobotId]);

  useEffect(() => {
    window.addEventListener("pointerdown", resumeFireSignalAudio, { once: true });
    window.addEventListener("keydown", resumeFireSignalAudio, { once: true });
    return () => {
      window.removeEventListener("pointerdown", resumeFireSignalAudio);
      window.removeEventListener("keydown", resumeFireSignalAudio);
    };
  }, [resumeFireSignalAudio]);

  useEffect(() => {
    const releaseOnBlur = () => stopMovement();
    window.addEventListener("blur", releaseOnBlur);
    return () => window.removeEventListener("blur", releaseOnBlur);
  }, [stopMovement]);

  const signIn = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanToken = token.trim();
    if (cleanToken.length < 32) {
      setMessage("Enter the dashboard token printed by the server.");
      return;
    }
    window.sessionStorage.setItem("fireline-dashboard-token", cleanToken);
    setStoredToken(cleanToken);
    setMessage("");
  };

  const signOut = () => {
    stopMovement();
    socket?.emit("control:release");
    socket?.disconnect();
    if (modeRequestTimeout.current !== null) {
      window.clearTimeout(modeRequestTimeout.current);
      modeRequestTimeout.current = null;
    }
    socketRef.current = null;
    activeMissionRef.current = null;
    window.sessionStorage.removeItem("fireline-dashboard-token");
    setStoredToken(null);
    setSocket(null);
    setHasControl(false);
    setConnected(false);
    setTelemetryByRobot({});
    setRobotStatuses([]);
    setEvents([]);
  };

  const clearRobotDisplayData = (robotId: string) => {
    setTelemetryByRobot((current) => {
      const next = { ...current };
      delete next[robotId];
      return next;
    });
    setFireSignalCountsByRobot((current) => {
      const next = { ...current };
      delete next[robotId];
      return next;
    });
    setSignalHistory((current) =>
      current.filter((entry) => entry.robotId !== robotId),
    );
    previousTelemetryRef.current.delete(robotId);
    previousFireDetectedRef.current.delete(robotId);
    lastTelemetryUiUpdateAtRef.current.delete(robotId);
    pumpStartedAtByRobotRef.current.delete(robotId);
    loggedFirstTelemetryRef.current.delete(robotId);
  };

  const connectRealRobot = (requestedRobotId: string) => {
    const robotId = requestedRobotId.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(robotId)) {
      setMessage("Enter a valid Robot ID before connecting the real robot.");
      return;
    }

    stopMovement();
    const activeMission = activeMissionRef.current;
    if (activeMission && activeMission.robotId !== robotId) {
      sendMissionAction("stop", activeMission.robotId);
    }
    socketRef.current?.emit("simulator:stop");
    clearRobotDisplayData(simulatorState.robotId ?? "sim-robot-1");
    clearRobotDisplayData("sim-robot-1");
    clearRobotDisplayData(robotId);
    setSimulatorState((current) => ({
      ...current,
      running: false,
      fireActive: false,
    }));
    setSavedRobotIds((current) =>
      current.includes(robotId) ? current : [...current, robotId],
    );
    setSelectedRobotId(robotId);
    setRobotIdInput(robotId);
    setRobotIdMasked(true);
    setRobotSelectionMode("real");
    setRealConnectionAttempt({
      robotId,
      startedAt: Date.now(),
      receivedTelemetry: false,
      error: null,
    });
    loggedFirstTelemetryRef.current.delete(robotId);
    setModeRequest(null);
    setMessage(`Connecting to real robot ${robotId}…`);
    const { url, path } = getControlServerConfig();
    console.info(`[robot] connect requested for ${robotId} via ${url}${path}`);
    const controlConnection = socketRef.current;
    if (controlConnection && !controlConnection.connected) {
      console.info(`[robot] opening control-server connection to ${url}${path}`);
      controlConnection.connect();
    }
  };

  const startSimulatorFromButton = (requestedRobotId: string) => {
    if (!simulatorState.enabled) {
      setMessage("The simulator is disabled on this control server.");
      return;
    }
    if (
      robotSelectionMode === "simulator" &&
      simulatorState.running &&
      simulatorState.robotId === requestedRobotId
    ) return;
    const robotId = requestedRobotId;
    const deviceId = "dashboard-simulator";
    if (!socket?.connected) {
      setSimulatorState((current) => ({
        ...current,
        message: "Connect to the control server before starting the simulator.",
      }));
      return;
    }

    stopMovement();
    const activeMission = activeMissionRef.current;
    if (activeMission) sendMissionAction("stop", activeMission.robotId);
    clearRobotDisplayData(robotId);
    setRealConnectionAttempt(null);
    setRobotSelectionMode("simulator");
    setSelectedRobotId(robotId);
    setRobotIdInput(robotId);
    setRobotIdMasked(true);
    setSimulatorState((current) => ({
      ...current,
      message: "Starting local simulator…",
    }));
    setSavedRobotIds((current) =>
      current.includes(robotId) ? current : [...current, robotId],
    );
    socket.emit("simulator:start", { deviceId, robotId });
  };

  const selectRobot = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const robotId = robotIdInput.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(robotId)) {
      setMessage("Robot ID must start with a letter or number and contain only letters, numbers, '.', '_' or '-'.");
      return;
    }
    if (connectionPanelMode === "simulator") {
      startSimulatorFromButton(robotId);
      return;
    }
    connectRealRobot(robotId);
  };

  const quickSelectRobot = (mode: "simulator" | "real") => {
    setConnectionPanelMode(mode);
    if (robotIdMasked) {
      setRobotIdInput(mode === "simulator" ? "sim-robot-1" : DEFAULT_REAL_ROBOT_ID);
      setRobotIdMasked(false);
    } else if (mode === "simulator" && robotIdInput === DEFAULT_REAL_ROBOT_ID) {
      setRobotIdInput("sim-robot-1");
    } else if (mode === "real" && robotIdInput === "sim-robot-1") {
      setRobotIdInput(DEFAULT_REAL_ROBOT_ID);
    }
  };

  const copyRobotSetupValues = async () => {
    const robotId = robotIdInput.trim() || DEFAULT_REAL_ROBOT_ID;
    const values = [
      `SERVER_HOST=${controlEndpoint.host}`,
      `SERVER_PORT=${controlEndpoint.port}`,
      `SERVER_USE_TLS=${controlEndpoint.useTls ? 1 : 0}`,
      `ROBOT_ID=${robotId}`,
    ].join("\n");
    try {
      await navigator.clipboard.writeText(values);
      setSetupValuesCopied(true);
      window.setTimeout(() => setSetupValuesCopied(false), 1800);
    } catch (error: unknown) {
      console.error("Unable to copy the ESP32 setup values.", error);
      setMessage("Unable to copy setup values. Check browser clipboard permissions.");
    }
  };

  const startSimulator = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!socket?.connected) {
      setMessage("Connect to the control server before starting the simulator.");
      return;
    }
    const deviceId = simulatorDeviceId.trim();
    const robotId = simulatorRobotId.trim();
    const validId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
    if (!validId.test(deviceId) || !validId.test(robotId)) {
      setSimulatorState((current) => ({
        ...current,
        message: "Device ID and Robot ID must use letters, numbers, '.', '_' or '-'.",
      }));
      return;
    }
    stopMovement();
    clearRobotDisplayData(robotId);
    setRealConnectionAttempt(null);
    setRobotSelectionMode("simulator");
    setSelectedRobotId(robotId);
    setRobotIdInput(robotId);
    setRobotIdMasked(true);
    socket.emit("simulator:start", { deviceId, robotId });
    setSimulatorState((current) => ({
      ...current,
      message: "Starting local simulator…",
    }));
  };

  const setSimulatorFire = (active: boolean) => {
    if (!socket?.connected || !simulatorState.robotId) return;
    socket.emit("simulator:fire", {
      robotId: simulatorState.robotId,
      active,
      direction: "FRONT",
    });
  };

  const stopSimulator = () => {
    socket?.emit("simulator:stop");
    clearRobotDisplayData(simulatorState.robotId ?? "sim-robot-1");
    if (robotSelectionMode === "simulator") {
      setSelectedRobotId("");
      setRobotSelectionMode("none");
    }
    setSimulatorState((current) => ({
      ...current,
      running: false,
      fireActive: false,
    }));
  };

  const sendCommand = (command: ControlCommand) => {
    if (!socket?.connected) {
      setMessage("Dashboard is disconnected from the control server.");
      return;
    }
    if (command !== "STOP" && !hasControl) {
      setMessage("Claim operator control before sending commands.");
      return;
    }
    if (command === "STOP" && activeMissionRef.current?.robotId === selectedRobotId) {
      activeMissionRef.current = null;
      setMissionProgress((current) => current
        ? { ...current, status: "rejected", message: "Stop requested." }
        : null);
    }
    reportCommand(selectedRobotId, command);
  };

  const stopRobot = () => {
    if (!socket?.connected) {
      setMessage("Dashboard is disconnected from the control server.");
      return;
    }
    stopMovement(false);
    if (activeMissionRef.current) {
      activeMissionRef.current = null;
      setMissionProgress((current) => current
        ? { ...current, status: "rejected", message: "Safe stop requested." }
        : null);
    }
    reportCommand(selectedRobotId, "STOP");
    reportCommand(selectedRobotId, "PUMP_OFF");
    reportCommand(selectedRobotId, "MANUAL");
    addEvent("Emergency stop requested", "alert");
    setModeRequest("manual");
    if (modeRequestTimeout.current !== null) {
      window.clearTimeout(modeRequestTimeout.current);
    }
    modeRequestTimeout.current = window.setTimeout(() => {
      setModeRequest(null);
      setMessage("Robot did not confirm manual mode. Check robot mode-command support and telemetry.");
      modeRequestTimeout.current = null;
    }, 5000);
  };

  const requestMode = (requestedMode: RequestedMode) => {
    if (!socket?.connected || !hasControl || !robotOnline) {
      setMessage("A live robot connection and operator control are required to change mode.");
      return;
    }
    if (robotMode === requestedMode) return;

    stopMovement(false);
    setModeRequest(requestedMode);
    setMessage("");
    if (modeRequestTimeout.current !== null) {
      window.clearTimeout(modeRequestTimeout.current);
    }
    modeRequestTimeout.current = window.setTimeout(() => {
      setModeRequest(null);
      setMessage("Robot did not confirm the requested mode. Check robot mode-command support and telemetry.");
      modeRequestTimeout.current = null;
    }, 5000);
    reportCommand(
      selectedRobotId,
      requestedMode === "autopilot" ? "AUTOPILOT_ON" : "MANUAL",
    );
  };

  const startMovement = (
    event: PointerEvent<HTMLButtonElement>,
    command: MovementCommand,
  ) => {
    event.preventDefault();
    if (
      !hasControl ||
      !robotOnline ||
      robotMode !== "manual" ||
      modeRequest !== null ||
      activeMovement.current
    ) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    activeMovement.current = command;
    activeMovementRobotId.current = selectedRobotId;
    sendCommand(command);
    movementHeartbeat.current = window.setInterval(
      () => socketRef.current?.emit("control:heartbeat", activeMovementRobotId.current),
      200,
    );
  };

  const onMovementRelease = () => stopMovement();
  if (storedToken === null) {
    return (
      <main className="login-screen">
        <div className="login-shell">
          <header className="login-header">
            <div className="login-brand">
              <span className="login-brand-mark"><Flame size={22} strokeWidth={2} /></span>
              <span className="login-brand-copy"><strong>FIRE-FIGHTER</strong><span>DIY Fire Fighting Robot</span></span>
            </div>
            <div className="login-portal-badge"><span /> MAIN UI <i /> SECURE ACCESS</div>
          </header>

          <div className="login-layout">
            <section className="login-intro" aria-labelledby="login-title">
              <p className="login-kicker">FIRELINE ROBOT OPERATIONS</p>
              <h1 id="login-title">Robots on the fireline.<span>Operators in command.</span></h1>
              <p className="login-lead">
                Plan response routes, monitor robot status and take manual control from one secure operations dashboard.
              </p>
              <div className="login-capabilities">
                <div className="login-capability">
                  <MapPin size={17} aria-hidden="true" />
                  <span><strong>Live 3D tracking</strong><small>Map robots and fire signals.</small></span>
                </div>
                <div className="login-capability">
                  <Radio size={17} aria-hidden="true" />
                  <span><strong>Mission control</strong><small>Monitor units and sensors.</small></span>
                </div>
                <div className="login-capability">
                  <Activity size={17} aria-hidden="true" />
                  <span><strong>Simulator ready</strong><small>Rehearse before deployment.</small></span>
                </div>
              </div>
            </section>

            <form className="login-panel" onSubmit={signIn} aria-labelledby="login-form-title">
              <div className="login-form-heading">
                <div className="brand-mark"><Flame size={22} strokeWidth={2.2} /></div>
                <div>
                  <p className="eyebrow">TOKEN-GATED CONTROL CENTER</p>
                  <h2 id="login-form-title">Operator access</h2>
                </div>
              </div>
              <p className="login-copy">
                Enter the dashboard token printed when the control server started.
              </p>
              <label htmlFor="access-token">Dashboard token</label>
              <input
                id="access-token"
                autoComplete="current-password"
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                required
              />
              {message && <p className="form-message" role="alert">{message}</p>}
              <button className="primary-button login-submit" type="submit">
                <LockKeyhole size={16} /> Connect to control center
              </button>
              <p className="secure-note"><ShieldAlert size={14} /> Token stays in this browser session.</p>
            </form>
          </div>

          <footer className="login-footer">
            <span>FIRELINE // CONTROL CENTER</span>
            <span>Operator authentication required</span>
          </footer>
        </div>
      </main>
    );
  }

  return (
    <main className="earth-shell" data-theme={theme}>
      <header className="earth-topbar">
        <div className="earth-brand">
          <Flame className="earth-brand-logo" size={22} strokeWidth={2.2} />
          <span className="earth-brand-copy"><strong>FIRE-FIGHTER</strong><span>DIY Fire Fighting Robot</span></span>
        </div>
        <div className="earth-view-title"><span>MAIN UI</span><strong>3D WORLD TRACKING</strong></div>
        <div className="earth-topbar-right">
          <div className={`connection-pill ${robotOnline ? "is-live" : "is-offline"}`}>
            {robotOnline ? <Wifi size={15} /> : <WifiOff size={15} />}
            <span>
              {robotSelectionMode === "none"
                ? "NO ROBOT CONNECTED"
                : robotOnline
                  ? "ROBOT ONLINE"
                  : robotSelectionMode === "real" && realConnectionAttempt?.error
                    ? "ROBOT ERROR"
                    : "ROBOT OFFLINE"}
            </span>
          </div>
          <span className={`server-indicator ${connected ? "is-live" : ""}`}>
            <span className="status-dot" /> {connected ? "LINKED" : "NO SERVER"}
          </span>
          <button
            type="button"
            className="theme-toggle"
            aria-label="Night mode enabled"
            aria-pressed="true"
            title="Night mode enabled"
            disabled
          >
            <Moon size={18} />
          </button>
          <button className="icon-button signout-button" onClick={signOut} aria-label="Sign out" title="Sign out">
            <LogOut size={17} />
          </button>
        </div>
      </header>

      <div className="earth-stage">
        <section className="earth-map" aria-label="3D robot tracking map">
          <GoogleMap
            telemetry={telemetry}
            theme={theme}
            robotAddress={locationName}
            controlsVisible={mapControlsVisible}
            fire={telemetry?.fireDetected === true ? fireLocation : null}
            route={telemetry?.route ?? null}
          />
          {!gpsAvailable && (
            <div className="map-overlay">
              <span className="map-crosshair"><Crosshair size={17} /></span>
              <div className="map-overlay-copy">
                <strong>Waiting for GPS fix</strong>
                <span>Map is ready; robot position appears with telemetry.</span>
              </div>
            </div>
          )}
          {gpsAvailable && (
            <div className="map-coordinate-tag"><MapPin size={13} /> ROBOT POSITION</div>
          )}
          <button
            type="button"
            className="map-view-badge"
            onClick={() => setMapControlsVisible((visible) => !visible)}
            aria-expanded={mapControlsVisible}
            aria-controls="map-navigation-controls"
            aria-label={mapControlsVisible ? "Hide map controls" : "Show map controls"}
            title={mapControlsVisible ? "Hide map controls" : "Show map controls"}
          >
            <Radio size={13} />
            <span>LIVE 3D GLOBE</span>
          </button>
          <span className="map-attribution">
            Imagery, terrain &amp; place labels © Esri · Buildings &amp; geocoding © OpenStreetMap contributors · Photon
          </span>
        </section>

        {(leftOpen || rightOpen) && (
          <button
            type="button"
            className="sidebar-backdrop"
            aria-label="Close sidebars"
            onClick={() => {
              setLeftOpen(false);
              setRightOpen(false);
            }}
          />
        )}
        <button
          type="button"
          className="sidebar-toggle sidebar-toggle-left"
          aria-label="Toggle left sidebar"
          aria-controls="robot-controls-sidebar"
          aria-expanded={leftOpen}
          title={leftOpen ? "Collapse robot controls" : "Expand robot controls"}
          onClick={() => setLeftOpen((open) => !open)}
        >
          <ChevronRight className={leftOpen ? "is-open" : ""} size={19} aria-hidden="true" />
        </button>
        <aside
          id="robot-controls-sidebar"
          className={`side-panel left-panel ${leftOpen ? "" : "is-collapsed"}`}
          aria-label="Robot drive and actuator controls"
          aria-hidden={!leftOpen}
          inert={!leftOpen}
        >
          <div className="side-panel-content">
          <nav className="sidebar-card-rail" aria-label="Robot controls cards">
            {LEFT_SIDEBAR_CARDS.map(({ id, label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                aria-label={label}
                aria-pressed={leftCards.includes(id)}
                title={label}
                onClick={() => toggleCard(id, setLeftCards)}
              >
                <Icon size={16} aria-hidden="true" />
              </button>
            ))}
          </nav>

          <section className="sidebar-card" hidden={!leftCards.includes("fleet")}>
            <ActiveUnitCard
              robotId={selectedRobotId || null}
              mode={connectionPanelMode}
              status={activeUnitStatus}
              lastTelemetryAt={telemetry?.receivedAt ?? null}
              battery={telemetry?.battery}
              onModeChange={quickSelectRobot}
            />
            <form className="robot-selector" onSubmit={selectRobot}>
              <div className="robot-selector-heading">
                <div>
                  <span className="robot-selector-kicker">Unit selector</span>
                  <label htmlFor="active-robot-id">Robot ID</label>
                </div>
                <div className="active-robot-count" title={`${activeRobotCount} active robots`}>
                  <span className="status-dot" />
                  <strong>{activeRobotCount}</strong>
                  <span>ONLINE</span>
                </div>
              </div>
              <div className="robot-selector-row">
                <div className="robot-id-input-shell">
                  <Crosshair size={14} aria-hidden="true" />
                  <input
                    id="active-robot-id"
                    className={robotIdMasked || robotIdInput.trim() ? "has-robot-id" : ""}
                    list="active-robot-ids"
                    value={robotIdMasked ? "******" : robotIdInput}
                    onFocus={() => {
                      if (robotIdMasked) {
                        setRobotIdInput("");
                        setRobotIdMasked(false);
                      }
                    }}
                    onChange={(event) => {
                      setRobotIdInput(event.target.value);
                      setRobotIdMasked(false);
                    }}
                    maxLength={32}
                    pattern={robotIdMasked ? undefined : "[A-Za-z0-9][A-Za-z0-9._-]{0,31}"}
                    aria-label={robotIdMasked ? "Selected Robot ID hidden. Focus to enter a different ID." : "Robot ID to select"}
                    placeholder="Enter identifier"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <datalist id="active-robot-ids">
                  {[...new Set([
                    ...savedRobotIds,
                    ...robotStatuses.map((status) => status.robotId),
                  ])].map((robotId) => (
                    <option key={robotId} value={robotId} />
                  ))}
                </datalist>
                <button
                  type="submit"
                  aria-label={`Add Robot ID for ${connectionPanelMode === "real" ? "real robot" : "simulator"}`}
                >
                  <span>ADD</span>
                  <ArrowRight size={12} aria-hidden="true" />
                </button>
              </div>
            </form>
            {connectionPanelMode === "real" ? (
              <div className="robot-connection-details" aria-label="Real robot connection details">
                <div className="detail-row">
                  <span>ESP32 connection</span>
                  <strong>{connectionPanelStatus}</strong>
                </div>
                <div className="detail-row">
                  <span>Server</span>
                  <strong>{controlEndpoint.host}:{controlEndpoint.port}</strong>
                </div>
                <div className="detail-row">
                  <span>Socket / TLS</span>
                  <strong>{controlEndpoint.useTls ? "wss · TLS enabled" : "ws · TLS disabled"}</strong>
                </div>
                <div className="detail-row">
                  <span>Device token</span>
                  <strong>
                    {deviceTokenConfigured === null
                      ? connected ? "Checking" : "Unavailable"
                      : deviceTokenConfigured ? "Configured" : "Not configured"}
                  </strong>
                </div>
                <ol className="robot-setup-steps">
                  <li>Connect the ESP32 to 2.4 GHz Wi-Fi.</li>
                  <li>Run <code>npm run robot:setup</code>.</li>
                  <li>Upload the ESP32 firmware.</li>
                  <li>Wait for “Authenticated with the control server” in Serial Monitor.</li>
                  <li>Choose Real robot, select <code>robot-1</code>, then press ADD.</li>
                </ol>
                <button
                  type="button"
                  className="copy-setup-values"
                  onClick={() => void copyRobotSetupValues()}
                >
                  {setupValuesCopied ? "SETUP VALUES COPIED" : "COPY SETUP VALUES"}
                </button>
              </div>
            ) : (
              <div className="robot-connection-details" aria-label="Simulator connection details">
                <div className="detail-row">
                  <span>Simulator</span>
                  <strong>
                    {!simulatorState.enabled
                      ? "Disabled"
                      : simulatorState.running ? "Running" : "Stopped"}
                  </strong>
                </div>
                <button
                  type="button"
                  className="simulator-settings-button"
                  onClick={() => setSimulatorDialogOpen(true)}
                >
                  Simulator settings
                </button>
              </div>
            )}
          </section>

          <section className="sidebar-card" hidden={!leftCards.includes("mode")}>
            <div className={`control-lock ${hasControl ? "control-held" : ""}`}>
              <span className={`control-status-dot ${hasControl ? "active" : ""}`} />
              <span>{hasControl ? "Operator control held" : controlOccupied ? "Another operator is driving" : "Control not held"}</span>
              {!hasControl && connected && !controlOccupied && (
                <button className="claim-button" onClick={() => socket?.emit("control:claim")}>Claim</button>
              )}
            </div>
            <section className="sidebar-section">
              <div className="sidebar-section-heading">
                <h2>Driving mode</h2>
                <span className={`mode-confirmation ${robotMode === "autopilot" ? "mode-auto" : ""}`}>
                  {modeRequest ? "SWITCHING…" : robotMode === "unknown" ? "UNKNOWN" : robotMode.toUpperCase()}
                </span>
              </div>
              <div className="mode-switch" role="group" aria-label="Robot driving mode">
                <button
                  className={`mode-option ${robotMode === "manual" ? "mode-option-active" : ""}`}
                  aria-pressed={robotMode === "manual"}
                  disabled={!hasControl || !robotOnline || modeRequest !== null}
                  onClick={() => requestMode("manual")}
                >
                  <ArrowUp size={17} />
                  <span><strong>Manual</strong><small>Operator drives</small></span>
                </button>
                <button
                  className={`mode-option ${robotMode === "autopilot" ? "mode-option-active mode-option-auto" : ""}`}
                  aria-pressed={robotMode === "autopilot"}
                  disabled={!hasControl || !robotOnline || modeRequest !== null}
                  onClick={() => requestMode("autopilot")}
                >
                  <Crosshair size={17} />
                  <span><strong>Autopilot</strong><small>Onboard robot logic</small></span>
                </button>
              </div>
              <p className="mode-note">Mode changes are confirmed by robot telemetry.</p>
            </section>
          </section>

          <section className="sidebar-card manual-section" hidden={!leftCards.includes("manual")}>
            <div className="sidebar-section-heading">
              <h2>Manual drive</h2>
              <span className="hold-label">HOLD TO MOVE</span>
            </div>
            <div className="dpad" aria-label="Directional controls">
              <span className="dpad-center-label">DRIVE</span>
              <button className="direction-button direction-up" aria-label="Move forward"
                disabled={!hasControl || !robotOnline || robotMode !== "manual" || modeRequest !== null}
                onPointerDown={(event) => startMovement(event, "FORWARD")}
                onPointerUp={onMovementRelease} onPointerLeave={onMovementRelease}
                onPointerCancel={onMovementRelease}
                onContextMenu={(event) => event.preventDefault()}
                onLostPointerCapture={onMovementRelease}><ArrowUp size={22} /></button>
              <button className="direction-button direction-left" aria-label="Turn left"
                disabled={!hasControl || !robotOnline || robotMode !== "manual" || modeRequest !== null}
                onPointerDown={(event) => startMovement(event, "LEFT")}
                onPointerUp={onMovementRelease} onPointerLeave={onMovementRelease}
                onPointerCancel={onMovementRelease}
                onContextMenu={(event) => event.preventDefault()}
                onLostPointerCapture={onMovementRelease}><ArrowLeft size={21} /></button>
              <button className="direction-button direction-right" aria-label="Turn right"
                disabled={!hasControl || !robotOnline || robotMode !== "manual" || modeRequest !== null}
                onPointerDown={(event) => startMovement(event, "RIGHT")}
                onPointerUp={onMovementRelease} onPointerLeave={onMovementRelease}
                onPointerCancel={onMovementRelease}
                onContextMenu={(event) => event.preventDefault()}
                onLostPointerCapture={onMovementRelease}><ArrowRight size={21} /></button>
              <button className="direction-button direction-down" aria-label="Move backward"
                disabled={!hasControl || !robotOnline || robotMode !== "manual" || modeRequest !== null}
                onPointerDown={(event) => startMovement(event, "BACKWARD")}
                onPointerUp={onMovementRelease} onPointerLeave={onMovementRelease}
                onPointerCancel={onMovementRelease}
                onContextMenu={(event) => event.preventDefault()}
                onLostPointerCapture={onMovementRelease}><ArrowDown size={22} /></button>
            </div>
            <button
              className="stop-button"
              onClick={() => sendCommand("STOP")}
              disabled={!connected}
            >
              <span className="stop-square" /> STOP
            </button>
            <p className="sidebar-safety-note"><ShieldAlert size={13} /> Direction controls are hold-to-run and lease protected.</p>
          </section>

          <section className="sidebar-card telemetry-section" hidden={!leftCards.includes("location")}>
            <div className="telemetry-section-heading"><MapPin size={15} /><h3>Robot location &amp; mission</h3></div>
            <div className="telemetry-section-heading">
              <span className={`gps-state ${gpsAvailable ? "fix-live" : ""}`}><i />{gpsAvailable ? "GPS FIX" : "NO FIX"}</span>
            </div>
            <div className="coordinate-grid">
              <div><span>LATITUDE</span><strong>{formatCoordinate(telemetry?.gps.latitude)}</strong></div>
              <div><span>LONGITUDE</span><strong>{formatCoordinate(telemetry?.gps.longitude)}</strong></div>
            </div>
            <div className="detail-row"><span>Address</span><strong>{locationName}</strong></div>
            <div className="detail-row"><span>Mission state</span><strong>{selectedMission?.status ?? telemetry?.status ?? "Not reported"}</strong></div>
            <div className="detail-row"><span>Heading</span><strong>{telemetry?.heading == null ? "—" : `${telemetry.heading.toFixed(0)}°`}</strong></div>
            <div className="detail-row"><span>Speed</span><strong>{telemetry?.speed === undefined ? "—" : `${telemetry.speed.toFixed(2)} m/s`}</strong></div>
            <div className="detail-row"><span>Battery</span><strong>{telemetry?.battery == null ? "—" : `${telemetry.battery.toFixed(0)}%`}</strong></div>
            <div className="mission-actions">
              <button
                type="button"
                className="mission-action-button mission-action-secondary"
                disabled={!hasControl || !robotOnline || (selectedMission?.status === "sent" || selectedMission?.status === "accepted")}
                onClick={() => sendMissionAction("return_home", selectedRobotId)}
              >
                Return home
              </button>
              {(selectedMission?.status === "sent" || selectedMission?.status === "accepted") && (
                <button
                  type="button"
                  className="mission-action-button mission-action-stop"
                  onClick={() => sendMissionAction("stop", selectedRobotId)}
                >
                  Stop mission
                </button>
              )}
            </div>
            {selectedMission?.message && <p className="sensor-footnote">{selectedMission.message}</p>}
            <p className="sensor-footnote">Waypoint movement is operator-initiated and capped at 0.3 m/s here; firmware must enforce the local stop lease.</p>
          </section>

          <section className="sidebar-card" hidden={!leftCards.includes("emergency")}>
            <div className="sidebar-section-heading">
              <h2>Emergency stop &amp; activity</h2>
              <span className="hold-label">PRIORITY STOP</span>
            </div>
            <button className="stop-button" onClick={stopRobot} disabled={!connected}>
              <span className="stop-square" /> SAFE STOP · ALL ACTUATORS
            </button>
            <div className="command-report" role="status" aria-live="polite">
              <strong>{selectedCommandStatus?.command ?? "No command sent"}</strong>
              <span>
                {!selectedCommandStatus
                  ? "Hardware state unavailable"
                  : selectedCommandStatus.status === "sent"
                    ? "Sent · awaiting relay response"
                    : selectedCommandStatus.status === "accepted"
                      ? "Relay accepted · hardware state awaits telemetry"
                      : "Rejected by control relay"}
              </span>
            </div>
            <div className="event-stream-card activity-stream-card" aria-label="Selected robot activity">
              <div className="event-stream-heading">
                <span><Activity size={14} /> RECENT ACTIVITY</span>
                <span className={`event-stream-indicator ${connected ? "is-connected" : ""}`} />
              </div>
              <ol className="event-stream-list" aria-live="polite" aria-relevant="additions">
                {selectedEvents.length === 0 ? (
                  <li className="event-stream-empty">Waiting for robot events</li>
                ) : selectedEvents.map((entry) => (
                  <li className={`event-stream-entry event-${entry.kind}`} key={entry.id}>
                    <time>{entry.time}</time>
                    <span>{entry.message}</span>
                  </li>
                ))}
              </ol>
            </div>
          </section>
          </div>
        </aside>

        <button
          type="button"
          className="sidebar-toggle sidebar-toggle-right"
          aria-label="Toggle right sidebar"
          aria-controls="robot-telemetry-sidebar"
          aria-expanded={rightOpen}
          title={rightOpen ? "Collapse telemetry" : "Expand telemetry"}
          onClick={() => setRightOpen((open) => !open)}
        >
          <ChevronRight className={rightOpen ? "is-open" : ""} size={19} aria-hidden="true" />
        </button>
        <aside
          id="robot-telemetry-sidebar"
          className={`side-panel right-panel ${rightOpen ? "" : "is-collapsed"}`}
          aria-label="Live robot telemetry"
          aria-hidden={!rightOpen}
          inert={!rightOpen}
        >
          <div className="side-panel-content">
          <div className="telemetry-panel-heading">
            <div><span>LIVE DATA</span><h2>Robot telemetry</h2></div>
            <span className={`telemetry-pulse ${telemetryFresh ? "pulse-active" : ""}`} />
          </div>

          <nav className="sidebar-card-rail" aria-label="Robot telemetry cards">
            {RIGHT_SIDEBAR_CARDS.map(({ id, label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                aria-label={label}
                aria-pressed={rightCards.includes(id)}
                title={label}
                onClick={() => toggleCard(id, setRightCards)}
              >
                <Icon size={16} aria-hidden="true" />
              </button>
            ))}
          </nav>

          <section className="sidebar-card" hidden={!rightCards.includes("signal")}>
            <section className={`fire-signal-card ${fireSignal.detected ? "fire-signal-active" : ""}`} aria-label="Live fire signal radar monitor">
            <div className="fire-signal-heading">
              <span><span className="fire-signal-live-dot" /> FIRE SIGNAL MONITOR</span>
              <strong>
                {telemetry?.simulated
                  ? fireSignal.detected ? "SIMULATED SIGNAL" : "SIMULATOR"
                  : fireSignal.detected ? "DETECTED" : fireSignal.direction === "CLEAR" ? "CLEAR" : fireSignal.level}
              </strong>
            </div>
            <div className="fire-signal-readout">
              <div className="fire-signal-radar" style={radarStyle}>
                <span className="radar-grid" aria-hidden="true" />
                <span className="radar-sweep" aria-hidden="true" />
                <span className="radar-core" aria-hidden="true" />
                <span
                  className={`radar-zone radar-left ${fireSignal.sensors.left >= 25 ? "radar-zone-active" : ""}`}
                  style={{ "--blip-size": `${10 + fireSignal.sensors.left * 0.1}px`, "--blip-opacity": 0.18 + fireSignal.sensors.left / 125 } as CSSProperties}
                  aria-hidden="true"
                />
                <span
                  className={`radar-zone radar-front ${fireSignal.sensors.front >= 25 ? "radar-zone-active" : ""}`}
                  style={{ "--blip-size": `${10 + fireSignal.sensors.front * 0.1}px`, "--blip-opacity": 0.18 + fireSignal.sensors.front / 125 } as CSSProperties}
                  aria-hidden="true"
                />
                <span
                  className={`radar-zone radar-right ${fireSignal.sensors.right >= 25 ? "radar-zone-active" : ""}`}
                  style={{ "--blip-size": `${10 + fireSignal.sensors.right * 0.1}px`, "--blip-opacity": 0.18 + fireSignal.sensors.right / 125 } as CSSProperties}
                  aria-hidden="true"
                />
                <span className="radar-direction-label radar-direction-left" aria-hidden="true">L</span>
                <span className="radar-direction-label radar-direction-front" aria-hidden="true">F</span>
                <span className="radar-direction-label radar-direction-right" aria-hidden="true">R</span>
                <div className="radar-hud" aria-label="Signal status">
                  <span className="radar-hud-count"><b>{String(fireSignalCount).padStart(2, "0")}</b> SIGNALS</span>
                  {fireSignal.detected && (
                    <span className="radar-hud-area" role="status">{fireSignal.direction} AREA</span>
                  )}
                </div>
              </div>
            </div>
            </section>
            <div className="signal-last-update">
              <span>{telemetry?.simulated ? "SIMULATED SENSOR DATA" : robotOnline ? "LIVE SENSOR DATA" : "WAITING FOR LIVE DATA"}</span>
              <time>{telemetry ? new Date(telemetry.receivedAt).toLocaleTimeString() : "No telemetry timestamp"}</time>
            </div>
          </section>

          <section className="sidebar-card telemetry-section signal-history-section" hidden={!rightCards.includes("history")} aria-label="Fire signal notification history">
            <div className="telemetry-section-heading">
              <Flame size={15} />
              <h3>Fire signal history</h3>
              <span>{selectedSignalHistory.length}</span>
              <button
                type="button"
                className="signal-sound-toggle"
                aria-label={fireSignalSoundEnabled ? "Mute fire signal sound" : "Enable fire signal sound"}
                aria-pressed={fireSignalSoundEnabled}
                onClick={() => {
                  const enabled = !fireSignalSoundEnabledRef.current;
                  fireSignalSoundEnabledRef.current = enabled;
                  setFireSignalSoundEnabled(enabled);
                  if (enabled) resumeFireSignalAudio();
                }}
              >
                {fireSignalSoundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
              </button>
            </div>
            <ol className="event-stream-list signal-history-list" aria-live="polite" aria-relevant="additions">
              {selectedSignalHistory.length === 0 ? (
                <li className="event-stream-empty">No fire signals yet</li>
              ) : selectedSignalHistory.map((entry) => (
                <li className="event-stream-entry event-alert" key={entry.id}>
                  <time>{entry.time}</time>
                  <span>{entry.simulated ? "SIMULATED · " : ""}{entry.robotId} · {entry.direction} · {entry.strength}% · ADC {entry.sensorValue} · Robot GPS: {entry.robotLocation}</span>
                </li>
              ))}
            </ol>
          </section>

          <section className="sidebar-card telemetry-section" hidden={!rightCards.includes("fire-location")}>
            <div className="telemetry-section-heading"><MapPin size={15} /><h3>Fire location</h3></div>
            <div className="detail-row"><span>Signal status</span><strong>{telemetry?.fireDetected ? "Confirmed active" : "No active signal"}</strong></div>
            <div className="detail-row"><span>Sensor direction</span><strong>{fireSignal.detected ? fireSignal.direction : "No active signal"}</strong></div>
            <div className="detail-row"><span>Fire latitude</span><strong>{formatCoordinate(fireLocation?.latitude)}</strong></div>
            <div className="detail-row"><span>Fire longitude</span><strong>{formatCoordinate(fireLocation?.longitude)}</strong></div>
            <div className="detail-row"><span>Distance to fire</span><strong>{distanceToFire === null ? "Unavailable" : `${Math.round(distanceToFire)} m`}</strong></div>
            <button
              type="button"
              className="mission-action-button"
              disabled={!canRespondToFire || (selectedMission?.status === "sent" || selectedMission?.status === "accepted")}
              onClick={() => fireLocation && sendMissionAction("goto_waypoint", selectedRobotId, true, fireLocation)}
            >
              {selectedMission?.action === "goto_waypoint" && selectedMission.status === "accepted"
                ? "Robot en route to signal"
                : "Start fire response"}
            </button>
            <p className="sensor-footnote">
              A reported fire GPS fix is shown as a pulsing map marker and route. Selecting the marker frames both locations; starting response requires an explicit operator action.
            </p>
          </section>

          <section className="sidebar-card" hidden={!rightCards.includes("pump")}>
            <div className="telemetry-section-heading"><Activity size={15} /><h3>Water pump</h3></div>
            <section className={`pump-control ${telemetry?.pump ? "pump-active" : ""}`}>
              <div className="pump-control-copy">
                <span className={`pump-indicator ${telemetry?.pump ? "pump-on" : ""}`} />
                <div>
                  <strong>{telemetry?.pump ? "Running" : telemetry ? "Off" : "Unknown"}</strong>
                  <span>
                    {telemetry?.pump
                      ? pumpStartedAt === undefined
                        ? "Run duration unknown"
                        : `Running ${formatElapsedDuration(now - pumpStartedAt)}`
                      : "State from robot telemetry"}
                  </span>
                </div>
              </div>
              <button
                role="switch"
                aria-checked={telemetry?.pump ?? false}
                aria-label="Toggle water pump"
                className={`switch ${telemetry?.pump ? "switch-on" : ""}`}
                disabled={
                  !telemetry ||
                  (telemetry.pump
                    ? !robotOnline
                    : !hasControl || !robotOnline || !canRespondToFire)
                }
                onClick={() => sendMissionAction(
                  telemetry?.pump ? "stop_pump" : "start_pump",
                  selectedRobotId,
                )}
              ><span /></button>
            </section>
            <div className="event-stream-heading pump-history-heading"><span>PUMP ACTIVITY</span></div>
            <ol className="event-stream-list pump-history-list">
              {selectedEvents.filter((entry) => entry.message.startsWith("Water pump")).length === 0 ? (
                <li className="event-stream-empty">No pump changes received</li>
              ) : selectedEvents
                .filter((entry) => entry.message.startsWith("Water pump"))
                .map((entry) => (
                  <li className="event-stream-entry event-telemetry" key={entry.id}>
                    <time>{entry.time}</time><span>{entry.message}</span>
                  </li>
                ))}
            </ol>
            <p className="sensor-footnote">Water volume, tank level and pump fault feedback are not reported by this robot.</p>
          </section>

          <section className="sidebar-card telemetry-section" hidden={!rightCards.includes("health")}>
            <div className="telemetry-section-heading"><Flame size={15} /><h3>Flame sensors</h3><span>RAW ADC</span></div>
            <div className="sensor-list">
              {([
                ["Right", telemetry?.sensors.right],
                ["Front", telemetry?.sensors.front],
                ["Left", telemetry?.sensors.left],
              ] as const).map(([label, value]) => (
                <div className="sensor-row" key={label}>
                  <span className="sensor-name"><span className="sensor-tick" />{label}</span>
                  <strong className="sensor-value">{value ?? "—"}</strong>
                  <span className="sensor-unit">{value === undefined ? "WAIT" : "/ 4095"}</span>
                </div>
              ))}
            </div>
            <p className="sensor-footnote">Raw outputs only; sensor polarity and fire thresholds are hardware-specific.</p>
            <div className="telemetry-section-heading health-heading"><Wifi size={15} /><h3>System health</h3></div>
            <div className="detail-row"><span>Backend connection</span><strong>{connected ? "Online" : "Offline"}</strong></div>
            <div className="detail-row"><span>Robot device link</span><strong>{robotOnline ? "Online" : "Offline"}</strong></div>
            <div className="detail-row"><span>Data source</span><strong>{telemetry?.simulated ? "Local simulator" : telemetry ? "Robot telemetry" : "Unknown"}</strong></div>
            <div className="detail-row"><span>Mode reported</span><strong>{telemetry?.mode ?? "Unknown"}</strong></div>
            <div className="detail-row"><span>Movement</span><strong>{telemetry?.movement ?? "Not reported"}</strong></div>
            <div className="detail-row"><span>GPS</span><strong>{gpsAvailable ? "Fix" : "No fix / unknown"}</strong></div>
            <div className="detail-row"><span>Last packet</span><strong className="packet-time">{lastSeen}</strong></div>
            <p className="sensor-footnote">Motor driver, servo, battery and controller diagnostics are not available in current telemetry.</p>
            <div className="telemetry-panel-footer"><Radio size={13} /> Values update from the robot connection.</div>
          </section>
          </div>
        </aside>

        {simulatorDialogOpen && simulatorState.enabled && (
          <div className="simulator-dialog-backdrop">
            <section
              className="simulator-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="simulator-dialog-title"
            >
              <button
                type="button"
                className="simulator-dialog-close"
                aria-label="Close simulator dialog"
                onClick={() => setSimulatorDialogOpen(false)}
              >
                <X size={17} />
              </button>
              <p className="eyebrow">LOCAL TEST MODE</p>
              <h2 id="simulator-dialog-title">Robot simulator</h2>
              {simulatorState.running ? (
                <>
                  <p className="simulator-description">
                    Simulated telemetry is active for this local test. No physical robot is connected by this simulator.
                  </p>
                  <div className="simulator-identity">
                    <span>Device ID</span><strong>{simulatorState.deviceId}</strong>
                    <span>Robot ID</span><strong>{simulatorState.robotId}</strong>
                  </div>
                  <button
                    type="button"
                    className={`simulator-fire-button ${simulatorState.fireActive ? "is-active" : ""}`}
                    aria-pressed={simulatorState.fireActive ?? false}
                    onClick={() => setSimulatorFire(!simulatorState.fireActive)}
                  >
                    {simulatorState.fireActive ? "CLEAR SIMULATED FIRE SIGNAL" : "TRIGGER SIMULATED FIRE SIGNAL"}
                  </button>
                  <p className="simulator-description">
                    The simulator models GPS movement, waypoint navigation, fire location, pump operation and return-home missions. It does not control physical hardware.
                  </p>
                  <button type="button" className="simulator-stop-button" onClick={stopSimulator}>
                    Stop simulator
                  </button>
                </>
              ) : (
                <form className="simulator-form" onSubmit={startSimulator}>
                  <p className="simulator-description">
                    Enter identifiers for this local simulated device. The dashboard session authenticates the simulator; physical devices still require their configured device token.
                  </p>
                  <label htmlFor="simulator-device-id">Device ID</label>
                  <input
                    id="simulator-device-id"
                    autoComplete="off"
                    value={simulatorDeviceId}
                    onChange={(event) => setSimulatorDeviceId(event.target.value)}
                    maxLength={32}
                    pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,31}"
                    required
                  />
                  <label htmlFor="simulator-robot-id">Robot ID</label>
                  <input
                    id="simulator-robot-id"
                    autoComplete="off"
                    value={simulatorRobotId}
                    onChange={(event) => setSimulatorRobotId(event.target.value)}
                    maxLength={32}
                    pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,31}"
                    required
                  />
                  <button className="simulator-launch-button" type="submit" disabled={!connected}>
                    Start local simulator
                  </button>
                </form>
              )}
              {simulatorState.message && (
                <p className="simulator-message" role="status">{simulatorState.message}</p>
              )}
            </section>
          </div>
        )}

        {message && (
          <div className="notice-banner app-notice" role="status">
            <ShieldAlert size={16} /><span>{message}</span>
            <button className="notice-dismiss" onClick={() => setMessage("")} aria-label="Dismiss message"><X size={15} /></button>
          </div>
        )}
      </div>
    </main>
  );
}
