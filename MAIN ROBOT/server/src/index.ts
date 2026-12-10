import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { Server, type Socket } from "socket.io";
import {
  advanceDrivingRoute,
  fetchDrivingRoute,
  type DrivingRoute,
} from "./road-routing.js";
import {
  isMovementCommand,
  isRobotCommandable,
  parseControlCommandRequest,
  parseMissionHeartbeat,
  parseMissionCommandRequest,
  parseSimulatorFireRequest,
  parseRobotId,
  parseRobotMissionAck,
  parseSimulatorStartRequest,
  parseTelemetry,
  type ControlCommand,
  type MovementCommand,
  type MissionCommandRequest,
  type Coordinates,
  type RobotCommand,
  type RobotMissionCommand,
  type RobotMissionAck,
  type RobotMovement,
  type RobotStatus,
  type TelemetryUpdate,
} from "./protocol.js";
import {
  loadWhatsAppConfig,
  sendWhatsAppFireAlert,
} from "./whatsapp.js";

interface ClientToServerEvents {
  "telemetry:report": (payload: unknown) => void;
  "control:claim": () => void;
  "control:command": (command: unknown) => void;
  "control:mission": (command: unknown) => void;
  "control:mission:heartbeat": (heartbeat: unknown) => void;
  "control:heartbeat": (robotId: unknown) => void;
  "control:release": () => void;
  "robots:status:request": () => void;
  "robot:configuration:request": (request: unknown) => void;
  "simulator:start": (request: unknown) => void;
  "simulator:fire": (request: unknown) => void;
  "simulator:stop": () => void;
  "robot:mission:ack": (ack: unknown) => void;
}

interface SimulatorStatus {
  enabled: boolean;
  running: boolean;
  deviceId?: string;
  robotId?: string;
  fireActive?: boolean;
  message?: string;
}

interface ServerToClientEvents {
  "robot:ready": (data: { movementLeaseMs: number; missionLeaseMs: number }) => void;
  "robot:command": (command: RobotCommand) => void;
  "robot:mission": (command: RobotMissionCommand) => void;
  "robot:mission:heartbeat": (heartbeat: {
    command_id: string;
    lease_ms: number;
  }) => void;
  "control:mission:ack": (ack: RobotMissionAck) => void;
  "robots:status": (statuses: RobotStatus[]) => void;
  "control:state": (state: { occupied: boolean }) => void;
  "control:granted": () => void;
  "control:revoked": () => void;
  "control:error": (error: { message: string; robotId?: string }) => void;
  "control:notice": (notice: { message: string }) => void;
  "control:ack": (ack: { robotId: string; command: ControlCommand; accepted: boolean }) => void;
  "telemetry:update": (telemetry: TelemetryUpdate) => void;
  "telemetry:error": (error: { message: string }) => void;
  "simulator:state": (state: SimulatorStatus) => void;
  "robot:configuration": (configuration: {
    robotId: string;
    deviceTokenConfigured: boolean;
  }) => void;
}

interface ClientData {
  role: "dashboard" | "device";
  robotId?: string;
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../");
dotenv.config({ path: resolve(projectRoot, ".env") });

const port = Number(process.env.PORT ?? 4100);
const host = process.env.HOST ?? "0.0.0.0";
const origins = (
  process.env.ALLOWED_ORIGINS ??
  process.env.CORS_ORIGIN ??
  "http://localhost:3000"
)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const MOVEMENT_LEASE_MS = 750;
const MOVEMENT_TIMEOUT_MS = 900;
const MISSION_LEASE_MS = 5000;
// The truck parks this far short of the fire (never on top of it) and sprays from there.
const FIRE_STANDOFF_METERS = 6;
const FIRE_PUMP_RANGE_METERS = 10;
const ROBOT_TELEMETRY_STALE_MS = 5000;
const DASHBOARD_ROOM = "dashboards";
const whatsappConfig = loadWhatsAppConfig();
if (!whatsappConfig) {
  console.warn(
    "[whatsapp] Fire alerts disabled; configure Meta WhatsApp Cloud API environment variables.",
  );
}
const SIMULATOR_ENABLED =
  process.env.NODE_ENV === "development" || process.env.ENABLE_SIMULATOR === "true";

interface SimulatedRobot {
  deviceId: string;
  robotId: string;
  ownerSocketId: string;
  timer: NodeJS.Timeout | null;
  fireActive: boolean;
  fireDirection: "LEFT" | "FRONT" | "RIGHT";
  mode: string;
  movement: RobotMovement;
  pump: boolean;
  latitude: number;
  longitude: number;
  home: Coordinates;
  heading: number;
  speed: number;
  battery: number;
  status: string;
  lastUpdateAt: number;
  fireLocation: Coordinates | null;
  fireOutAt: number | null;
  pumpCommandId: string | null;
  target: {
    commandId: string;
    location: Coordinates;
    path: Coordinates[];
    waypointIndex: number;
    maxSpeed: number;
    status: "navigating" | "returning_home";
  } | null;
}

function validateToken(name: string, value: string | undefined): string {
  if (!value || value.length < 32) {
    throw new Error(`${name} must be configured with at least 32 characters.`);
  }
  return value;
}

const dashboardToken = validateToken("DASHBOARD_TOKEN", process.env.DASHBOARD_TOKEN);
function loadDeviceTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  const configuredTokens = process.env.DEVICE_TOKENS_JSON;
  if (configuredTokens) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(configuredTokens);
    } catch (error: unknown) {
      throw new Error("DEVICE_TOKENS_JSON must contain a valid JSON object.", { cause: error });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("DEVICE_TOKENS_JSON must map Robot IDs to device tokens.");
    }
    for (const [robotId, token] of Object.entries(parsed)) {
      if (!parseRobotId(robotId) || typeof token !== "string") {
        throw new Error("DEVICE_TOKENS_JSON contains an invalid Robot ID or token.");
      }
      tokens.set(robotId, validateToken(`Device token for ${robotId}`, token));
    }
  } else if (process.env.DEVICE_TOKEN) {
    tokens.set("robot-1", validateToken("DEVICE_TOKEN", process.env.DEVICE_TOKEN));
  } else {
    throw new Error("Configure DEVICE_TOKEN or DEVICE_TOKENS_JSON.");
  }
  return tokens;
}

const deviceTokens = loadDeviceTokens();

function tokenMatches(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== "string") return false;
  const candidateBuffer = Buffer.from(candidate);
  const expectedBuffer = Buffer.from(expected);
  return (
    candidateBuffer.length === expectedBuffer.length &&
    timingSafeEqual(candidateBuffer, expectedBuffer)
  );
}

const httpServer = createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return;
  }

  if (request.url === "/api/telemetry") {
    if (request.method !== "POST") {
      response.writeHead(405, {
        allow: "POST",
        "content-type": "application/json",
      });
      response.end(JSON.stringify({ error: "Use POST for telemetry." }));
      return;
    }
    handleHttpTelemetry(request, response);
    return;
  }

  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: "Not found" }));
});

const io = new Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  ClientData
>(httpServer, {
  cors: {
    origin: origins,
    methods: ["GET", "POST"],
    credentials: false,
  },
  maxHttpBufferSize: 16_384,
});

type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  ClientData
>;
const robotSockets = new Map<string, AppSocket>();
let controllerSocketId: string | null = null;
const activeMovements = new Map<string, MovementCommand>();
const movementTimers = new Map<string, NodeJS.Timeout>();
const activeMissions = new Map<string, {
  commandId: string;
  ownerSocketId: string;
  timer: NodeJS.Timeout;
}>();
const pendingSimulatedMissions = new Map<string, string>();
const latestTelemetry = new Map<string, TelemetryUpdate>();
const activeFireLastSeenAt = new Map<string, number>();
const simulatedRobots = new Map<string, SimulatedRobot>();
const httpTelemetryReceivedAt = new Map<string, number>();
const httpTelemetryTimers = new Map<string, NodeJS.Timeout>();

function reportFireAlertTransition(update: TelemetryUpdate) {
  const now = Date.now();
  if (update.fireDetected !== true) {
    activeFireLastSeenAt.delete(update.robotId);
    return;
  }

  const lastSeenAt = activeFireLastSeenAt.get(update.robotId);
  activeFireLastSeenAt.set(update.robotId, now);
  if (lastSeenAt !== undefined && now - lastSeenAt < ROBOT_TELEMETRY_STALE_MS) {
    return;
  }
  if (!whatsappConfig) return;

  const location = update.fireLocation ??
    (update.gps.latitude !== null && update.gps.longitude !== null
      ? { latitude: update.gps.latitude, longitude: update.gps.longitude }
      : null);
  void sendWhatsAppFireAlert(whatsappConfig, update.robotId, location).catch(
    (error: unknown) => {
      console.error(
        `[whatsapp] Fire alert failed for ${update.robotId}:`,
        error,
      );
    },
  );
}

function handleHttpTelemetry(
  request: IncomingMessage,
  response: ServerResponse,
) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    response.writeHead(415, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Content-Type must be application/json." }));
    request.resume();
    return;
  }

  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (contentLength > 16_384) {
    response.writeHead(413, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Telemetry packet is too large." }));
    request.resume();
    return;
  }

  let body = "";
  let tooLarge = false;
  request.on("data", (chunk: Buffer | string) => {
    if (tooLarge) return;
    const text = chunk.toString();
    if (Buffer.byteLength(body) + Buffer.byteLength(text) > 16_384) {
      tooLarge = true;
      body = "";
      return;
    }
    body += text;
  });
  request.on("end", () => {
    if (tooLarge) {
      response.writeHead(413, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Telemetry packet is too large." }));
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Request body must be valid JSON." }));
      return;
    }

    const record = typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
    const robotId = parseRobotId(record?.robot_id);
    if (!robotId) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Telemetry must include a valid robot_id." }));
      return;
    }

    const expectedToken = deviceTokens.get(robotId);
    const authorization = request.headers.authorization;
    const suppliedToken = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!expectedToken || !tokenMatches(suppliedToken, expectedToken)) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Authentication failed for this Robot ID." }));
      return;
    }

    const telemetry = parseTelemetry(payload);
    if (!telemetry || (telemetry.robotId && telemetry.robotId !== robotId)) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Telemetry is invalid or its robot_id does not match." }));
      return;
    }
    if (robotSockets.get(robotId)?.connected || simulatedRobots.has(robotId)) {
      response.writeHead(409, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "This Robot ID already has a live telemetry source." }));
      return;
    }

    const receivedAt = Date.now();
    const update: TelemetryUpdate = { ...telemetry, robotId, receivedAt };
    reportFireAlertTransition(update);
    latestTelemetry.set(robotId, update);
    httpTelemetryReceivedAt.set(robotId, receivedAt);
    const existingTimer = httpTelemetryTimers.get(robotId);
    if (existingTimer) clearTimeout(existingTimer);
    httpTelemetryTimers.set(
      robotId,
      setTimeout(() => {
        if (httpTelemetryReceivedAt.get(robotId) !== receivedAt) return;
        httpTelemetryReceivedAt.delete(robotId);
        httpTelemetryTimers.delete(robotId);
        latestTelemetry.delete(robotId);
        emitRobotStatuses();
      }, ROBOT_TELEMETRY_STALE_MS),
    );
    io.to(DASHBOARD_ROOM).emit("telemetry:update", update);
    emitRobotStatuses();
    console.info(`[robot] HTTP telemetry received for ${robotId}`);
    response.writeHead(202, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, robotId, receivedAt }));
  });
}

function clearHttpTelemetry(robotId: string) {
  const timer = httpTelemetryTimers.get(robotId);
  if (timer) clearTimeout(timer);
  httpTelemetryTimers.delete(robotId);
  httpTelemetryReceivedAt.delete(robotId);
  latestTelemetry.delete(robotId);
}

function emitSimulatorState(state: SimulatorStatus, socket?: AppSocket) {
  if (socket) {
    socket.emit("simulator:state", state);
  } else {
    io.to(DASHBOARD_ROOM).emit("simulator:state", state);
  }
}

function publishSimulatedTelemetry(simulated: SimulatedRobot) {
  const sensorValue = simulated.fireActive ? 1200 : 4095;
  const update: TelemetryUpdate = {
    robotId: simulated.robotId,
    deviceId: simulated.deviceId,
    simulated: true,
    sensors: {
      left: simulated.fireActive && simulated.fireDirection === "LEFT" ? sensorValue : 4095,
      front: simulated.fireActive && simulated.fireDirection === "FRONT" ? sensorValue : 4095,
      right: simulated.fireActive && simulated.fireDirection === "RIGHT" ? sensorValue : 4095,
    },
    gps: { latitude: simulated.latitude, longitude: simulated.longitude },
    pump: simulated.pump,
    mode: simulated.mode,
    heading: simulated.heading,
    speed: simulated.speed,
    battery: simulated.battery,
    fireDetected: simulated.fireActive,
    fireLocation: simulated.fireActive ? simulated.fireLocation : null,
    route: simulated.target
      ? [
          { latitude: simulated.latitude, longitude: simulated.longitude },
          ...simulated.target.path.slice(simulated.target.waypointIndex + 1),
        ]
      : null,
    status: simulated.status,
    timestamp: new Date().toISOString(),
    movement: simulated.movement,
    receivedAt: Date.now(),
  };
  latestTelemetry.set(simulated.robotId, update);
  io.to(DASHBOARD_ROOM).emit("telemetry:update", update);
  emitRobotStatuses();
}

function distanceMeters(first: Coordinates, second: Coordinates): number {
  const radians = Math.PI / 180;
  const latitudeDelta = (second.latitude - first.latitude) * radians;
  const longitudeDelta = (second.longitude - first.longitude) * radians;
  const meanLatitude = ((first.latitude + second.latitude) / 2) * radians;
  return Math.hypot(
    latitudeDelta * 6_371_000,
    longitudeDelta * 6_371_000 * Math.cos(meanLatitude),
  );
}

function moveCoordinate(
  from: Coordinates,
  bearingDegrees: number,
  distance: number,
): Coordinates {
  const angularDistance = distance / 6_371_000;
  const bearing = (bearingDegrees * Math.PI) / 180;
  const latitude = (from.latitude * Math.PI) / 180;
  const longitude = (from.longitude * Math.PI) / 180;
  const nextLatitude = Math.asin(
    Math.sin(latitude) * Math.cos(angularDistance) +
      Math.cos(latitude) * Math.sin(angularDistance) * Math.cos(bearing),
  );
  const nextLongitude =
    longitude +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(latitude),
      Math.cos(angularDistance) - Math.sin(latitude) * Math.sin(nextLatitude),
    );
  return {
    latitude: (nextLatitude * 180) / Math.PI,
    longitude: (((nextLongitude * 180) / Math.PI + 540) % 360) - 180,
  };
}

function clearActiveMission(robotId: string, commandId: string): boolean {
  const mission = activeMissions.get(robotId);
  if (!mission || mission.commandId !== commandId) return false;
  clearTimeout(mission.timer);
  activeMissions.delete(robotId);
  return true;
}

function bearingBetween(from: Coordinates, to: Coordinates): number {
  const radians = Math.PI / 180;
  const bearing =
    Math.atan2(
      (to.longitude - from.longitude) * Math.cos(((from.latitude + to.latitude) / 2) * radians),
      to.latitude - from.latitude,
    ) / radians;
  return (bearing + 360) % 360;
}

/** Where the truck should stop when sent to a fire: FIRE_STANDOFF_METERS short of it, on the robot's side. */
function fireStandoffTarget(robot: Coordinates, fire: Coordinates): Coordinates {
  if (distanceMeters(robot, fire) <= FIRE_STANDOFF_METERS) return robot;
  return moveCoordinate(fire, bearingBetween(fire, robot), FIRE_STANDOFF_METERS);
}

function finishSimulatedMission(simulated: SimulatedRobot) {
  const target = simulated.target;
  if (!target) return;
  simulated.latitude = target.location.latitude;
  simulated.longitude = target.location.longitude;
  simulated.target = null;
  simulated.speed = 0;
  simulated.movement = "STOP";
  simulated.status = "arrived";
  clearActiveMission(simulated.robotId, target.commandId);
  io.to(DASHBOARD_ROOM).emit("control:mission:ack", {
    command_id: target.commandId,
    robot_id: simulated.robotId,
    status: "completed",
  });
}

function advanceAlongRoadPath(simulated: SimulatedRobot, distance: number): void {
  const target = simulated.target;
  if (!target) return;

  const progress = advanceDrivingRoute(
    target.path,
    target.waypointIndex,
    { latitude: simulated.latitude, longitude: simulated.longitude },
    distance,
  );
  simulated.latitude = progress.location.latitude;
  simulated.longitude = progress.location.longitude;
  target.waypointIndex = progress.waypointIndex;
  if (distance > 0) simulated.heading = progress.heading;
}

function remainingRoadDistance(simulated: SimulatedRobot): number {
  const target = simulated.target;
  if (!target || target.waypointIndex >= target.path.length - 1) return 0;

  let distance = distanceMeters(
    { latitude: simulated.latitude, longitude: simulated.longitude },
    target.path[target.waypointIndex + 1],
  );
  for (let index = target.waypointIndex + 1; index < target.path.length - 1; index += 1) {
    distance += distanceMeters(target.path[index], target.path[index + 1]);
  }
  return distance;
}

function advanceSimulator(simulated: SimulatedRobot) {
  const now = Date.now();
  const elapsedSeconds = Math.min((now - simulated.lastUpdateAt) / 1000, 0.5);
  simulated.lastUpdateAt = now;
  const currentLocation = {
    latitude: simulated.latitude,
    longitude: simulated.longitude,
  };
  if (simulated.target) {
    if (simulated.target.waypointIndex >= simulated.target.path.length - 1) {
      finishSimulatedMission(simulated);
    } else {
      const travelDistance = Math.min(
        remainingRoadDistance(simulated),
        simulated.target.maxSpeed * elapsedSeconds,
      );
      simulated.speed = elapsedSeconds > 0 ? travelDistance / elapsedSeconds : 0;
      advanceAlongRoadPath(simulated, travelDistance);
      simulated.movement = "FORWARD";
      simulated.mode = "autopilot";
      simulated.status = simulated.target.status;
    }
  } else if (simulated.mode === "manual" && elapsedSeconds > 0) {
    if (simulated.movement === "LEFT" || simulated.movement === "RIGHT") {
      const direction = simulated.movement === "LEFT" ? -1 : 1;
      simulated.heading = (simulated.heading + direction * 45 * elapsedSeconds + 360) % 360;
      simulated.speed = 0;
    } else if (simulated.movement === "FORWARD" || simulated.movement === "BACKWARD") {
      const direction = simulated.movement === "FORWARD" ? 1 : -1;
      simulated.speed = 0.25;
      const next = moveCoordinate(
        currentLocation,
        simulated.heading + (direction < 0 ? 180 : 0),
        simulated.speed * elapsedSeconds,
      );
      simulated.latitude = next.latitude;
      simulated.longitude = next.longitude;
    } else {
      simulated.speed = 0;
    }
  }

  if (
    simulated.pump &&
    simulated.fireActive &&
    simulated.fireLocation &&
    distanceMeters(
      { latitude: simulated.latitude, longitude: simulated.longitude },
      simulated.fireLocation,
    ) <= FIRE_PUMP_RANGE_METERS
  ) {
    simulated.fireOutAt ??= now + 7000;
    if (now >= simulated.fireOutAt) {
      simulated.fireActive = false;
      simulated.fireLocation = null;
      simulated.fireOutAt = null;
      simulated.pump = false;
      simulated.status = "manual";
      if (simulated.pumpCommandId) {
        clearActiveMission(simulated.robotId, simulated.pumpCommandId);
        io.to(DASHBOARD_ROOM).emit("control:mission:ack", {
          command_id: simulated.pumpCommandId,
          robot_id: simulated.robotId,
          status: "completed",
        });
        simulated.pumpCommandId = null;
      }
    }
  } else {
    simulated.fireOutAt = null;
  }

  publishSimulatedTelemetry(simulated);
}

function applySimulatedCommand(simulated: SimulatedRobot, command: ControlCommand) {
  if (isMovementCommand(command)) simulated.movement = command;
  else if (command === "STOP") simulated.movement = "STOP";
  else if (command === "PUMP_ON") simulated.pump = true;
  else if (command === "PUMP_OFF") simulated.pump = false;
  else if (command === "AUTOPILOT_ON") {
    simulated.mode = "autopilot";
    simulated.movement = "STOP";
  } else if (command === "MANUAL") {
    simulated.mode = "manual";
    simulated.movement = "STOP";
  }
  publishSimulatedTelemetry(simulated);
}

function acknowledgeSimulatedMission(
  simulated: SimulatedRobot,
  command: MissionCommandRequest,
  status: RobotMissionAck["status"],
  message?: string,
) {
  io.to(DASHBOARD_ROOM).emit("control:mission:ack", {
    command_id: command.command_id,
    robot_id: simulated.robotId,
    status,
    ...(message ? { message } : {}),
  });
}

function simulatedMissionDestination(
  simulated: SimulatedRobot,
  command: MissionCommandRequest,
): Coordinates | null {
  if (command.action === "return_home") return simulated.home;
  if (command.action !== "goto_waypoint" || command.target_lat === undefined || command.target_lng === undefined) {
    return null;
  }

  const destination = { latitude: command.target_lat, longitude: command.target_lng };
  if (
    simulated.fireActive &&
    simulated.fireLocation &&
    distanceMeters(destination, simulated.fireLocation) <= 2
  ) {
    return fireStandoffTarget(
      { latitude: simulated.latitude, longitude: simulated.longitude },
      simulated.fireLocation,
    );
  }
  return destination;
}

function applySimulatedMission(
  simulated: SimulatedRobot,
  command: MissionCommandRequest,
  route?: DrivingRoute,
): boolean {
  if (command.action === "goto_waypoint") {
    if (command.target_lat === undefined || command.target_lng === undefined ||
        command.max_speed === undefined) {
      return false;
    }
    if (!route || route.coordinates.length < 2) return false;
    const targetLocation = route.coordinates[route.coordinates.length - 1];
    simulated.latitude = route.coordinates[0].latitude;
    simulated.longitude = route.coordinates[0].longitude;
    simulated.heading = bearingBetween(route.coordinates[0], route.coordinates[1]);
    simulated.target = {
      commandId: command.command_id,
      location: targetLocation,
      path: route.coordinates,
      waypointIndex: 0,
      maxSpeed: command.max_speed,
      status: "navigating",
    };
    simulated.mode = "autopilot";
    simulated.status = "navigating";
    simulated.pump = false;
    simulated.pumpCommandId = null;
    simulated.movement = "STOP";
    acknowledgeSimulatedMission(simulated, command, "accepted");
    publishSimulatedTelemetry(simulated);
    return true;
  }

  if (command.action === "return_home") {
    if (command.max_speed === undefined) return false;
    if (!route || route.coordinates.length < 2) return false;
    const targetLocation = route.coordinates[route.coordinates.length - 1];
    simulated.latitude = route.coordinates[0].latitude;
    simulated.longitude = route.coordinates[0].longitude;
    simulated.heading = bearingBetween(route.coordinates[0], route.coordinates[1]);
    simulated.target = {
      commandId: command.command_id,
      location: targetLocation,
      path: route.coordinates,
      waypointIndex: 0,
      maxSpeed: command.max_speed,
      status: "returning_home",
    };
    simulated.mode = "autopilot";
    simulated.status = "returning_home";
    simulated.pump = false;
    simulated.pumpCommandId = null;
    simulated.movement = "STOP";
    acknowledgeSimulatedMission(simulated, command, "accepted");
    publishSimulatedTelemetry(simulated);
    return true;
  }

  if (command.action === "stop") {
    simulated.target = null;
    simulated.mode = "manual";
    simulated.status = "stopped";
    simulated.movement = "STOP";
    simulated.speed = 0;
    simulated.pump = false;
    simulated.pumpCommandId = null;
    simulated.fireOutAt = null;
    acknowledgeSimulatedMission(simulated, command, "completed");
    publishSimulatedTelemetry(simulated);
    return true;
  }

  if (command.action === "start_pump") {
    const robotLocation = {
      latitude: simulated.latitude,
      longitude: simulated.longitude,
    };
    if (
      !simulated.fireActive ||
      !simulated.fireLocation ||
      distanceMeters(robotLocation, simulated.fireLocation) > FIRE_PUMP_RANGE_METERS
    ) {
      acknowledgeSimulatedMission(
        simulated,
        command,
        "rejected",
        "The simulated robot must be close to the active fire before starting the pump.",
      );
      return true;
    }
    simulated.pump = true;
    simulated.pumpCommandId = command.command_id;
    simulated.status = "extinguishing";
    acknowledgeSimulatedMission(simulated, command, "accepted");
    publishSimulatedTelemetry(simulated);
    return true;
  }

  simulated.pump = false;
  simulated.pumpCommandId = null;
  simulated.fireOutAt = null;
  if (!simulated.target) simulated.status = simulated.mode;
  acknowledgeSimulatedMission(simulated, command, "completed");
  publishSimulatedTelemetry(simulated);
  return true;
}

function stopSimulator(robotId: string) {
  const simulated = simulatedRobots.get(robotId);
  if (!simulated) return;
  if (simulated.timer) clearInterval(simulated.timer);
  stopMission(robotId);
  const movementTimer = movementTimers.get(robotId);
  if (movementTimer) clearTimeout(movementTimer);
  movementTimers.delete(robotId);
  activeMovements.delete(robotId);
  simulatedRobots.delete(robotId);
  latestTelemetry.delete(robotId);
  emitRobotStatuses();
  emitSimulatorState({
    enabled: SIMULATOR_ENABLED,
    running: false,
    robotId: simulated.robotId,
    deviceId: simulated.deviceId,
  });
}

function stopOwnedSimulators(socketId: string) {
  for (const simulated of simulatedRobots.values()) {
    if (simulated.ownerSocketId === socketId) stopSimulator(simulated.robotId);
  }
}

function controlState() {
  io.emit("control:state", { occupied: controllerSocketId !== null });
}

function emitRobotCommand(
  robotId: string,
  command: ControlCommand,
  leaseMs?: number,
): boolean {
  const simulated = simulatedRobots.get(robotId);
  if (simulated) {
    applySimulatedCommand(simulated, command);
    return true;
  }

  const robotSocket = robotSockets.get(robotId);
  if (!robotSocket?.connected) return false;

  const payload: RobotCommand = {
    command,
    issuedAt: Date.now(),
    ...(leaseMs === undefined ? {} : { leaseMs }),
  };
  robotSocket.emit("robot:command", payload);
  return true;
}

function stopMission(robotId: string, commandId: string = randomUUID()) {
  const mission = activeMissions.get(robotId);
  if (mission) clearTimeout(mission.timer);
  activeMissions.delete(robotId);
  const simulated = simulatedRobots.get(robotId);
  if (simulated) {
    simulated.target = null;
    simulated.mode = "manual";
    simulated.status = "stopped";
    simulated.movement = "STOP";
    simulated.speed = 0;
    simulated.pump = false;
    simulated.pumpCommandId = null;
    simulated.fireOutAt = null;
    publishSimulatedTelemetry(simulated);
    io.to(DASHBOARD_ROOM).emit("control:mission:ack", {
      command_id: commandId,
      robot_id: robotId,
      status: "completed",
    });
  }
  const robotSocket = robotSockets.get(robotId);
  if (robotSocket?.connected) {
    robotSocket.emit("robot:mission", {
      command_id: commandId,
      robot_id: robotId,
      action: "stop",
      issued_at: new Date().toISOString(),
      lease_ms: MISSION_LEASE_MS,
    });
  }
}

function armMissionLease(
  robotId: string,
  commandId: string,
  ownerSocketId: string,
) {
  const previous = activeMissions.get(robotId);
  if (previous) clearTimeout(previous.timer);
  const timer = setTimeout(() => {
    const active = activeMissions.get(robotId);
    if (!active || active.commandId !== commandId) return;
    activeMissions.delete(robotId);
    stopMission(robotId);
    io.to(DASHBOARD_ROOM).emit("control:mission:ack", {
      command_id: commandId,
      robot_id: robotId,
      status: "rejected",
      message: "Mission lease expired; stop requested.",
    });
  }, MISSION_LEASE_MS);
  activeMissions.set(robotId, { commandId, ownerSocketId, timer });
}

function emitMissionCommand(
  robotId: string,
  command: MissionCommandRequest,
  route?: DrivingRoute,
): boolean {
  const simulated = simulatedRobots.get(robotId);
  if (simulated) return applySimulatedMission(simulated, command, route);
  const robotSocket = robotSockets.get(robotId);
  if (!robotSocket?.connected) return false;
  robotSocket.emit("robot:mission", {
    ...command,
    issued_at: new Date().toISOString(),
    lease_ms: MISSION_LEASE_MS,
  });
  return true;
}

function stopMovement(robotId: string) {
  const movementTimer = movementTimers.get(robotId);
  if (movementTimer) clearTimeout(movementTimer);
  movementTimers.delete(robotId);
  activeMovements.delete(robotId);
  emitRobotCommand(robotId, "STOP");
}

function stopAllActuators(robotId?: string) {
  const robotIds = robotId
    ? [robotId]
    : [...new Set([...robotSockets.keys(), ...simulatedRobots.keys()])];
  for (const id of robotIds) {
    stopMission(id);
    stopMovement(id);
    emitRobotCommand(id, "PUMP_OFF");
    emitRobotCommand(id, "MANUAL");
  }
}

function armMovementTimeout(robotId: string) {
  const movementTimer = movementTimers.get(robotId);
  if (movementTimer) clearTimeout(movementTimer);
  movementTimers.set(robotId, setTimeout(() => {
    movementTimers.delete(robotId);
    activeMovements.delete(robotId);
    emitRobotCommand(robotId, "STOP");
    io.emit("control:notice", {
      message: `Movement stopped because ${robotId}'s control heartbeat expired.`,
    });
  }, MOVEMENT_TIMEOUT_MS));
}

function emitRobotStatuses(socket?: AppSocket) {
  const statuses: RobotStatus[] = [
    ...[...robotSockets.entries()].map(([robotId, robotSocket]) => ({
      robotId,
      connected: robotSocket.connected,
      lastTelemetryAt: latestTelemetry.get(robotId)?.receivedAt ?? null,
    })),
    ...[...simulatedRobots.values()].map((simulated) => ({
      robotId: simulated.robotId,
      connected: true,
      lastTelemetryAt: latestTelemetry.get(simulated.robotId)?.receivedAt ?? null,
      simulated: true,
      deviceId: simulated.deviceId,
    })),
    ...[...httpTelemetryReceivedAt.entries()]
      .filter(([robotId]) =>
        !robotSockets.get(robotId)?.connected && !simulatedRobots.has(robotId),
      )
      .map(([robotId, receivedAt]) => ({
        robotId,
        connected: true,
        lastTelemetryAt: receivedAt,
      })),
  ];
  if (socket) {
    socket.emit("robots:status", statuses);
  } else {
    io.to(DASHBOARD_ROOM).emit("robots:status", statuses);
  }
}

io.use((socket, next) => {
  const token: unknown = socket.handshake.auth?.token;
  if (tokenMatches(token, dashboardToken)) {
    socket.data.role = "dashboard";
    next();
  } else {
    const suppliedRobotId: unknown = socket.handshake.auth?.robotId;
    const robotId = suppliedRobotId === undefined ? "robot-1" : parseRobotId(suppliedRobotId);
    const expectedToken = robotId ? deviceTokens.get(robotId) : undefined;
    if (!robotId || !expectedToken || !tokenMatches(token, expectedToken)) {
      next(new Error("Authentication failed. Check the Robot ID and device token."));
      return;
    }
    socket.data.role = "device";
    socket.data.robotId = robotId;
    next();
  }
});

io.on("connection", (socket) => {
  if (socket.data.role === "device") {
    const robotId = socket.data.robotId;
    if (!robotId || robotSockets.get(robotId)?.connected) {
      socket.disconnect(true);
      return;
    }
    clearHttpTelemetry(robotId);
    if (simulatedRobots.has(robotId)) stopSimulator(robotId);

    robotSockets.set(robotId, socket);
    socket.emit("robot:ready", {
      movementLeaseMs: MOVEMENT_LEASE_MS,
      missionLeaseMs: MISSION_LEASE_MS,
    });
    emitRobotStatuses();

    socket.on("telemetry:report", (payload) => {
      const telemetry = parseTelemetry(payload);
      if (!telemetry || (telemetry.robotId && telemetry.robotId !== robotId)) {
        socket.emit("telemetry:error", {
          message: telemetry
            ? `Telemetry rejected: robot_id must match authenticated Robot ID ${robotId}.`
            : "Telemetry rejected: check sensor, GPS, pump, and mode values.",
        });
        return;
      }

      const update: TelemetryUpdate = {
        ...telemetry,
        robotId,
        receivedAt: Date.now(),
      };
      reportFireAlertTransition(update);
      latestTelemetry.set(robotId, update);
      io.to(DASHBOARD_ROOM).emit("telemetry:update", update);
      emitRobotStatuses();
    });

    socket.on("robot:mission:ack", (value) => {
      const ack = parseRobotMissionAck(value);
      if (!ack || ack.robot_id !== robotId) {
        io.to(DASHBOARD_ROOM).emit("control:notice", {
          message: `Rejected an invalid mission acknowledgement from ${robotId}.`,
        });
        return;
      }

      const mission = activeMissions.get(robotId);
      if (
        mission?.commandId === ack.command_id &&
        (ack.status === "completed" || ack.status === "rejected")
      ) {
        clearTimeout(mission.timer);
        activeMissions.delete(robotId);
      }
      io.to(DASHBOARD_ROOM).emit("control:mission:ack", ack);
    });

    socket.on("disconnect", () => {
      if (robotSockets.get(robotId)?.id !== socket.id) return;
      robotSockets.delete(robotId);
      latestTelemetry.delete(robotId);
      stopAllActuators(robotId);
      emitRobotStatuses();
    });

    return;
  }

  socket.join(DASHBOARD_ROOM);
  emitRobotStatuses(socket);
  socket.emit("simulator:state", {
    enabled: SIMULATOR_ENABLED,
    running: false,
  });
  for (const telemetry of latestTelemetry.values()) {
    socket.emit("telemetry:update", telemetry);
  }
  for (const simulated of simulatedRobots.values()) {
    emitSimulatorState({
      enabled: SIMULATOR_ENABLED,
      running: true,
      deviceId: simulated.deviceId,
      robotId: simulated.robotId,
      fireActive: simulated.fireActive,
    }, socket);
  }
  socket.emit("control:state", { occupied: controllerSocketId !== null });

  socket.on("robot:configuration:request", (request) => {
    if (typeof request !== "object" || request === null || Array.isArray(request)) {
      return;
    }
    const robotId =
      "robotId" in request ? parseRobotId(request.robotId) : null;
    if (!robotId) return;
    socket.emit("robot:configuration", {
      robotId,
      deviceTokenConfigured: deviceTokens.has(robotId),
    });
  });

  socket.on("control:claim", () => {
    if (controllerSocketId && controllerSocketId !== socket.id) {
      socket.emit("control:error", {
        message: "Another dashboard currently holds control.",
      });
      return;
    }

    controllerSocketId = socket.id;
    socket.emit("control:granted");
    controlState();
  });

  socket.on("control:command", (value) => {
    const request = parseControlCommandRequest(value);
    if (!request) {
      socket.emit("control:error", { message: "Unsupported robot command or Robot ID." });
      return;
    }
    const { robotId, command } = request;
    const robotSocket = robotSockets.get(robotId);
    const simulated = simulatedRobots.has(robotId);

    if (!robotSocket?.connected && !simulated) {
      if (command === "STOP") {
        stopMovement(robotId);
        socket.emit("control:ack", { robotId, command, accepted: false });
      } else {
        socket.emit("control:error", {
          message: `Robot ${robotId} is not connected.`,
          robotId,
        });
      }
      return;
    }

    const telemetry = latestTelemetry.get(robotId);
    if (!isRobotCommandable(telemetry)) {
      const message = telemetry
        ? `Robot ${robotId} is connected in read-only telemetry mode.`
        : `Robot ${robotId} has not reported telemetry yet.`;
      socket.emit("control:error", { message });
      socket.emit("control:ack", { robotId, command, accepted: false });
      return;
    }

    if (command === "PUMP_ON") {
      const fireLocation = telemetry?.fireLocation;
      const latitude = telemetry?.gps.latitude;
      const longitude = telemetry?.gps.longitude;
      if (
        !telemetry?.fireDetected ||
        Date.now() - telemetry.receivedAt > ROBOT_TELEMETRY_STALE_MS ||
        latitude === null ||
        latitude === undefined ||
        longitude === null ||
        longitude === undefined ||
        !fireLocation ||
        distanceMeters({ latitude, longitude }, fireLocation) > 10
      ) {
        socket.emit("control:error", {
          message: `Robot ${robotId} must report an active nearby fire before starting the pump.`,
          robotId,
        });
        socket.emit("control:ack", { robotId, command, accepted: false });
        return;
      }
    }

    if (command === "STOP") {
      stopMission(robotId);
      stopMovement(robotId);
      socket.emit("control:ack", {
        robotId,
        command,
        accepted: true,
      });
      return;
    }

    if (command === "PUMP_OFF") {
      emitRobotCommand(robotId, command);
      socket.emit("control:ack", { robotId, command, accepted: true });
      return;
    }

    if (command === "MANUAL") {
      stopMission(robotId);
      stopMovement(robotId);
      emitRobotCommand(robotId, command);
      socket.emit("control:ack", { robotId, command, accepted: true });
      return;
    }

    if (
      controllerSocketId !== socket.id &&
      !(simulated && command === "AUTOPILOT_ON")
    ) {
      socket.emit("control:error", {
        message: "Claim control before sending robot commands.",
        robotId,
      });
      return;
    }

    if (command === "AUTOPILOT_ON") stopMovement(robotId);

    const leaseMs = isMovementCommand(command) ? MOVEMENT_LEASE_MS : undefined;
    if (isMovementCommand(command) || command === "AUTOPILOT_ON") {
      stopMission(robotId);
    }
    emitRobotCommand(robotId, command, leaseMs);
    if (isMovementCommand(command)) {
      activeMovements.set(robotId, command);
      armMovementTimeout(robotId);
    }
    socket.emit("control:ack", { robotId, command, accepted: true });
  });

  socket.on("control:mission", async (value) => {
    const request = parseMissionCommandRequest(value);
    if (!request) {
      socket.emit("control:error", { message: "Invalid mission command or target coordinates." });
      return;
    }

    const { robot_id: robotId, action } = request;
    const robotSocket = robotSockets.get(robotId);
    const simulated = simulatedRobots.has(robotId);
    if (!robotSocket?.connected && !simulated) {
      socket.emit("control:error", { message: `Robot ${robotId} is not connected.`, robotId });
      return;
    }

    const safetyAction = action === "stop" || action === "stop_pump";
    if (!safetyAction && controllerSocketId !== socket.id) {
      socket.emit("control:error", {
        message: "Claim control before sending mission commands.",
        robotId,
      });
      return;
    }

    const telemetry = latestTelemetry.get(robotId);
    if (
      !safetyAction &&
      (!isRobotCommandable(telemetry) ||
        !telemetry ||
        Date.now() - telemetry.receivedAt > ROBOT_TELEMETRY_STALE_MS)
    ) {
      const message = telemetry
        ? Date.now() - telemetry.receivedAt > ROBOT_TELEMETRY_STALE_MS
          ? `Robot ${robotId} telemetry is stale; wait for a fresh GPS/status report.`
          : `Robot ${robotId} is connected in read-only telemetry mode.`
        : `Robot ${robotId} has not reported telemetry yet.`;
      socket.emit("control:error", { message, robotId });
      return;
    }

    if (
      (action === "goto_waypoint" || action === "return_home") &&
      (!telemetry ||
        telemetry.gps.latitude === null ||
        telemetry.gps.longitude === null)
    ) {
      socket.emit("control:error", {
        message: `Robot ${robotId} needs a current GPS fix before navigation.`,
        robotId,
      });
      return;
    }

    if (action === "start_pump") {
      const robotLocation = telemetry?.gps;
      const fireLocation = telemetry?.fireLocation;
      const robotLatitude = robotLocation?.latitude;
      const robotLongitude = robotLocation?.longitude;
      if (
        !telemetry?.fireDetected ||
        robotLatitude === null ||
        robotLatitude === undefined ||
        robotLongitude === null ||
        robotLongitude === undefined ||
        !fireLocation ||
        distanceMeters(
          { latitude: robotLatitude, longitude: robotLongitude },
          fireLocation,
        ) > 10
      ) {
        socket.emit("control:error", {
          message: `Robot ${robotId} must report an active nearby fire before starting the pump.`,
          robotId,
        });
        return;
      }
    }

    if (action === "stop") {
      pendingSimulatedMissions.delete(robotId);
      stopMovement(robotId);
      stopMission(robotId, request.command_id);
      return;
    }

    if (action === "stop_pump") {
      const activeMission = activeMissions.get(robotId);
      if (activeMission) {
        clearTimeout(activeMission.timer);
        activeMissions.delete(robotId);
        io.to(DASHBOARD_ROOM).emit("control:mission:ack", {
          command_id: activeMission.commandId,
          robot_id: robotId,
          status: "rejected",
          message: "Mission stopped by pump-off request.",
        });
      }
    }

    const leaseAction =
      action === "goto_waypoint" ||
      action === "return_home" ||
      action === "start_pump";
    if (
      leaseAction &&
      (activeMissions.has(robotId) || pendingSimulatedMissions.has(robotId))
    ) {
      socket.emit("control:error", {
        message: `Robot ${robotId} already has an active waypoint mission.`,
        robotId,
      });
      return;
    }

    const simulatedRobot = simulatedRobots.get(robotId);
    let drivingRoute: DrivingRoute | undefined;
    if (
      simulatedRobot &&
      (action === "goto_waypoint" || action === "return_home")
    ) {
      const destination = simulatedMissionDestination(simulatedRobot, request);
      if (!destination) {
        socket.emit("control:error", {
          message: "A valid destination is required to plan the simulated road route.",
          robotId,
        });
        return;
      }

      pendingSimulatedMissions.set(robotId, request.command_id);
      try {
        drivingRoute = await fetchDrivingRoute(
          { latitude: simulatedRobot.latitude, longitude: simulatedRobot.longitude },
          destination,
        );
      } catch (error: unknown) {
        if (pendingSimulatedMissions.get(robotId) === request.command_id) {
          pendingSimulatedMissions.delete(robotId);
        }
        const message =
          error instanceof Error ? error.message : "Unable to plan the simulated road route.";
        socket.emit("control:error", { message, robotId });
        return;
      }

      if (
        pendingSimulatedMissions.get(robotId) !== request.command_id ||
        controllerSocketId !== socket.id ||
        !socket.connected
      ) {
        if (pendingSimulatedMissions.get(robotId) === request.command_id) {
          pendingSimulatedMissions.delete(robotId);
        }
        return;
      }
      pendingSimulatedMissions.delete(robotId);
    }

    if (!emitMissionCommand(robotId, request, drivingRoute)) {
      socket.emit("control:error", {
        message: `Mission command could not be sent to robot ${robotId}.`,
        robotId,
      });
      return;
    }

    if (leaseAction) {
      armMissionLease(robotId, request.command_id, socket.id);
    }
  });

  socket.on("control:mission:heartbeat", (value) => {
    const heartbeat = parseMissionHeartbeat(value);
    if (!heartbeat) return;
    const robotId = heartbeat.robot_id;
    const mission = robotId ? activeMissions.get(robotId) : undefined;
    const robotSocket = robotId ? robotSockets.get(robotId) : undefined;
    const simulated = robotId ? simulatedRobots.has(robotId) : false;
    if (
      controllerSocketId !== socket.id ||
      !robotId ||
      !mission ||
      mission.ownerSocketId !== socket.id ||
      mission.commandId !== heartbeat.command_id ||
      (!robotSocket?.connected && !simulated)
    ) {
      return;
    }

    armMissionLease(robotId, mission.commandId, socket.id);
    if (robotSocket?.connected) {
      robotSocket.emit("robot:mission:heartbeat", {
        command_id: mission.commandId,
        lease_ms: MISSION_LEASE_MS,
      });
    }
  });

  socket.on("control:heartbeat", (value) => {
    const robotId = parseRobotId(value);
    const robotSocket = robotId ? robotSockets.get(robotId) : undefined;
    const activeMovement = robotId ? activeMovements.get(robotId) : undefined;
    if (
      controllerSocketId === socket.id &&
      robotId &&
      (robotSocket?.connected || simulatedRobots.has(robotId)) &&
      activeMovement
    ) {
      emitRobotCommand(robotId, activeMovement, MOVEMENT_LEASE_MS);
      armMovementTimeout(robotId);
    }
  });

  socket.on("control:release", () => {
    if (controllerSocketId !== socket.id) return;
    stopAllActuators();
    controllerSocketId = null;
    socket.emit("control:revoked");
    controlState();
  });

  socket.on("robots:status:request", () => {
    emitRobotStatuses(socket);
  });

  socket.on("simulator:start", (value) => {
    const request = parseSimulatorStartRequest(value);
    if (!SIMULATOR_ENABLED) {
      socket.emit("simulator:state", {
        enabled: false,
        running: false,
        message: "The simulator is disabled outside local development.",
      });
      return;
    }
    if (!request) {
      socket.emit("simulator:state", {
        enabled: true,
        running: false,
        message: "Enter a valid Device ID and Robot ID.",
      });
      return;
    }
    if (
      robotSockets.get(request.robotId)?.connected ||
      simulatedRobots.has(request.robotId) ||
      httpTelemetryReceivedAt.has(request.robotId) ||
      [...simulatedRobots.values()].some(
        (simulated) => simulated.deviceId === request.deviceId,
      )
    ) {
      socket.emit("simulator:state", {
        enabled: true,
        running: false,
        message: "That Device ID or Robot ID is already connected.",
      });
      return;
    }

    const simulated: SimulatedRobot = {
      deviceId: request.deviceId,
      robotId: request.robotId,
      ownerSocketId: socket.id,
      timer: null,
      fireActive: false,
      fireDirection: "FRONT",
      mode: "manual",
      movement: "STOP",
      pump: false,
      latitude: 22.3569,
      longitude: 91.7832,
      home: { latitude: 22.3569, longitude: 91.7832 },
      heading: 0,
      speed: 0,
      battery: 100,
      status: "manual",
      lastUpdateAt: Date.now(),
      fireLocation: null,
      fireOutAt: null,
      pumpCommandId: null,
      target: null,
    };
    simulatedRobots.set(request.robotId, simulated);
    simulated.timer = setInterval(
      () => advanceSimulator(simulated),
      250,
    );
    publishSimulatedTelemetry(simulated);
    emitSimulatorState({
      enabled: true,
      running: true,
      deviceId: simulated.deviceId,
      robotId: simulated.robotId,
      fireActive: simulated.fireActive,
    });
  });

  socket.on("simulator:fire", (value) => {
    const request = parseSimulatorFireRequest(value);
    const simulated = request
      ? simulatedRobots.get(request.robotId)
      : undefined;
    if (
      !SIMULATOR_ENABLED ||
      !request ||
      !simulated ||
      simulated.ownerSocketId !== socket.id ||
      controllerSocketId !== socket.id
    ) {
      socket.emit("simulator:state", {
        enabled: SIMULATOR_ENABLED,
        running: Boolean(simulated),
        message: "This simulator session cannot change fire sensor state.",
      });
      return;
    }

    simulated.fireActive = request.active;
    simulated.fireDirection = request.direction;
    simulated.fireLocation = request.active
      ? moveCoordinate(
          {
            latitude: simulated.latitude,
            longitude: simulated.longitude,
          },
          simulated.heading +
            (request.direction === "LEFT" ? -90 : request.direction === "RIGHT" ? 90 : 0),
          50,
        )
      : null;
    simulated.fireOutAt = null;
    publishSimulatedTelemetry(simulated);
    emitSimulatorState({
      enabled: true,
      running: true,
      deviceId: simulated.deviceId,
      robotId: simulated.robotId,
      fireActive: simulated.fireActive,
    });
  });

  socket.on("simulator:stop", () => {
    const owned = [...simulatedRobots.values()].filter(
      (simulated) => simulated.ownerSocketId === socket.id,
    );
    for (const simulated of owned) stopSimulator(simulated.robotId);
    if (owned.length === 0) {
      socket.emit("simulator:state", {
        enabled: SIMULATOR_ENABLED,
        running: false,
      });
    }
  });

  socket.on("disconnect", () => {
    stopOwnedSimulators(socket.id);
    if (controllerSocketId !== socket.id) return;
    stopAllActuators();
    controllerSocketId = null;
    controlState();
  });
});

httpServer.listen(port, host, () => {
  console.log(`Control server listening on http://${host}:${port}`);
  console.log(`Allowed dashboard origins: ${origins.join(", ")}`);
});

function shutdown() {
  stopAllActuators();
  for (const robotId of simulatedRobots.keys()) stopSimulator(robotId);
  io.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
