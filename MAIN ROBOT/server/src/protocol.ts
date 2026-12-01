export const CONTROL_COMMANDS = [
  "FORWARD",
  "BACKWARD",
  "LEFT",
  "RIGHT",
  "STOP",
  "PUMP_ON",
  "PUMP_OFF",
  "AUTOPILOT_ON",
  "MANUAL",
] as const;

export type ControlCommand = (typeof CONTROL_COMMANDS)[number];
export type MovementCommand = "FORWARD" | "BACKWARD" | "LEFT" | "RIGHT";
export type RobotMovement = MovementCommand | "STOP";
export type RobotAction =
  | "goto_waypoint"
  | "stop"
  | "start_pump"
  | "stop_pump"
  | "return_home";

export const MAX_WAYPOINT_SPEED_MPS = 0.5;

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export interface RobotTelemetry {
  sensors: {
    right: number;
    front: number;
    left: number;
  };
  gps: {
    latitude: number | null;
    longitude: number | null;
  };
  pump: boolean;
  mode: string;
  robotId?: string;
  heading?: number | null;
  speed?: number;
  battery?: number | null;
  fireDetected?: boolean;
  fireLocation?: Coordinates | null;
  status?: string;
  timestamp?: string;
  movement?: RobotMovement;
}

export interface TelemetryUpdate extends RobotTelemetry {
  robotId: string;
  receivedAt: number;
  simulated?: boolean;
  deviceId?: string;
  route?: Coordinates[] | null;
}

export interface RobotStatus {
  robotId: string;
  connected: boolean;
  lastTelemetryAt: number | null;
  simulated?: boolean;
  deviceId?: string;
}

export interface SimulatorStartRequest {
  deviceId: string;
  robotId: string;
}

export interface SimulatorFireRequest {
  active: boolean;
  direction: "LEFT" | "FRONT" | "RIGHT";
  robotId: string;
}

export interface ControlCommandRequest {
  robotId: string;
  command: ControlCommand;
}

export interface RobotCommand {
  command: ControlCommand;
  issuedAt: number;
  leaseMs?: number;
}

export interface MissionCommandRequest {
  command_id: string;
  robot_id: string;
  action: RobotAction;
  target_lat?: number;
  target_lng?: number;
  max_speed?: number;
}

export interface RobotMissionCommand extends MissionCommandRequest {
  issued_at: string;
  lease_ms: number;
}

export interface RobotMissionAck {
  command_id: string;
  robot_id: string;
  status: "accepted" | "rejected" | "completed";
  message?: string;
}

export interface MissionHeartbeat {
  command_id: string;
  robot_id: string;
}

const COMMAND_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSensorReading(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 4095
  );
}

function isCoordinate(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}

export function parseRobotId(value: unknown): string | null {
  return typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(value)
    ? value
    : null;
}

export function parseSimulatorStartRequest(
  value: unknown,
): SimulatorStartRequest | null {
  if (!isRecord(value)) return null;
  const deviceId = parseRobotId(value.deviceId);
  const robotId = parseRobotId(value.robotId);
  return deviceId && robotId ? { deviceId, robotId } : null;
}

export function parseSimulatorFireRequest(
  value: unknown,
): SimulatorFireRequest | null {
  if (!isRecord(value)) return null;
  const robotId = parseRobotId(value.robotId);
  const direction = value.direction;
  if (
    !robotId ||
    typeof value.active !== "boolean" ||
    (direction !== "LEFT" && direction !== "FRONT" && direction !== "RIGHT")
  ) {
    return null;
  }
  return { robotId, active: value.active, direction };
}

export function parseTelemetry(value: unknown): RobotTelemetry | null {
  if (!isRecord(value) || !isRecord(value.sensors)) {
    return null;
  }

  const { right, front, left } = value.sensors;
  const standardGps = "lat" in value || "lng" in value;
  const gps = standardGps
    ? { latitude: value.lat, longitude: value.lng }
    : isRecord(value.gps)
      ? value.gps
      : null;
  if (!gps) return null;
  const { latitude, longitude } = gps;
  const noFix = latitude === null && longitude === null;
  const validFix =
    isCoordinate(latitude, -90, 90) && isCoordinate(longitude, -180, 180);
  const fireLatitude = value.fire_lat;
  const fireLongitude = value.fire_lng;
  let fireLocation: Coordinates | null | undefined;
  if (fireLatitude === null && fireLongitude === null) {
    fireLocation = null;
  } else if (isCoordinate(fireLatitude, -90, 90) &&
      isCoordinate(fireLongitude, -180, 180)) {
    fireLocation = { latitude: fireLatitude, longitude: fireLongitude };
  } else if (fireLatitude !== undefined || fireLongitude !== undefined) {
    return null;
  }

  const heading = value.heading;
  const speed = value.speed;
  const battery = value.battery;
  const fireDetected = value.fire_detected;
  const status = value.status;
  const timestamp = value.timestamp;
  const reportedRobotId =
    value.robot_id === undefined ? undefined : parseRobotId(value.robot_id);
  const validTimestamp =
    typeof timestamp === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(timestamp) &&
    Number.isFinite(Date.parse(timestamp));

  if (
    !isSensorReading(right) ||
    !isSensorReading(front) ||
    !isSensorReading(left) ||
    (!noFix && !validFix) ||
    typeof value.pump !== "boolean" ||
    typeof value.mode !== "string" ||
    value.mode.trim().length === 0 ||
    value.mode.length > 32 ||
    (value.robot_id !== undefined && !reportedRobotId) ||
    (heading !== undefined &&
      heading !== null &&
      !isCoordinate(heading, 0, 360)) ||
    (speed !== undefined &&
      (typeof speed !== "number" ||
        !Number.isFinite(speed) ||
        speed < 0 ||
        speed > 10)) ||
    (battery !== undefined &&
      battery !== null &&
      !isCoordinate(battery, 0, 100)) ||
    (fireDetected !== undefined && typeof fireDetected !== "boolean") ||
    (status !== undefined &&
      (typeof status !== "string" ||
        status.trim().length === 0 ||
        status.length > 32)) ||
    (timestamp !== undefined && !validTimestamp) ||
    (value.movement !== undefined &&
      value.movement !== "STOP" &&
      value.movement !== "FORWARD" &&
      value.movement !== "BACKWARD" &&
      value.movement !== "LEFT" &&
      value.movement !== "RIGHT")
  ) {
    return null;
  }

  return {
    sensors: { right, front, left },
    gps: { latitude, longitude },
    pump: value.pump,
    mode: value.mode.trim(),
    ...(reportedRobotId ? { robotId: reportedRobotId } : {}),
    ...(heading === undefined ? {} : { heading }),
    ...(speed === undefined ? {} : { speed }),
    ...(battery === undefined ? {} : { battery }),
    ...(fireDetected === undefined ? {} : { fireDetected }),
    ...(fireLocation === undefined ? {} : { fireLocation }),
    ...(status === undefined ? {} : { status: status.trim() }),
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(value.movement === undefined ? {} : { movement: value.movement }),
  };
}

export function parseControlCommand(value: unknown): ControlCommand | null {
  return typeof value === "string" &&
    (CONTROL_COMMANDS as readonly string[]).includes(value)
    ? (value as ControlCommand)
    : null;
}

export function parseControlCommandRequest(value: unknown): ControlCommandRequest | null {
  if (!isRecord(value)) return null;
  const robotId = parseRobotId(value.robotId);
  const command = parseControlCommand(value.command);
  return robotId && command ? { robotId, command } : null;
}

export function parseMissionCommandRequest(
  value: unknown,
): MissionCommandRequest | null {
  if (!isRecord(value)) return null;
  const { command_id: commandId, action } = value;
  const robotId = parseRobotId(value.robot_id);
  if (
    typeof commandId !== "string" ||
    !COMMAND_ID_PATTERN.test(commandId) ||
    !robotId ||
    (action !== "goto_waypoint" &&
      action !== "stop" &&
      action !== "start_pump" &&
      action !== "stop_pump" &&
      action !== "return_home")
  ) {
    return null;
  }

  if (action === "goto_waypoint" || action === "return_home") {
    if (
      typeof value.max_speed !== "number" ||
      !Number.isFinite(value.max_speed) ||
      value.max_speed <= 0 ||
      value.max_speed > MAX_WAYPOINT_SPEED_MPS
    ) {
      return null;
    }
  } else if (value.max_speed !== undefined) {
    return null;
  }

  if (action === "goto_waypoint") {
    if (
      !isCoordinate(value.target_lat, -90, 90) ||
      !isCoordinate(value.target_lng, -180, 180)
    ) {
      return null;
    }
  } else if (value.target_lat !== undefined || value.target_lng !== undefined) {
    return null;
  }

  return {
    command_id: commandId,
    robot_id: robotId,
    action,
    ...(value.target_lat === undefined ? {} : { target_lat: value.target_lat }),
    ...(value.target_lng === undefined ? {} : { target_lng: value.target_lng }),
    ...(value.max_speed === undefined ? {} : { max_speed: value.max_speed }),
  };
}

export function parseRobotMissionAck(value: unknown): RobotMissionAck | null {
  if (!isRecord(value)) return null;
  const { command_id: commandId, status, message } = value;
  const robotId = parseRobotId(value.robot_id);
  if (
    typeof commandId !== "string" ||
    !COMMAND_ID_PATTERN.test(commandId) ||
    !robotId ||
    (status !== "accepted" && status !== "rejected" && status !== "completed") ||
    (message !== undefined &&
      (typeof message !== "string" || message.length > 256))
  ) {
    return null;
  }
  return {
    command_id: commandId,
    robot_id: robotId,
    status,
    ...(message === undefined ? {} : { message }),
  };
}

export function parseMissionHeartbeat(value: unknown): MissionHeartbeat | null {
  if (!isRecord(value) || typeof value.command_id !== "string") return null;
  const robotId = parseRobotId(value.robot_id);
  return robotId && COMMAND_ID_PATTERN.test(value.command_id)
    ? { command_id: value.command_id, robot_id: robotId }
    : null;
}

export function isMovementCommand(
  command: ControlCommand,
): command is MovementCommand {
  return (
    command === "FORWARD" ||
    command === "BACKWARD" ||
    command === "LEFT" ||
    command === "RIGHT"
  );
}

export function isRobotCommandable(
  telemetry: Pick<RobotTelemetry, "mode"> | undefined,
): boolean {
  return Boolean(
    telemetry && telemetry.mode.trim().toLowerCase() !== "monitor",
  );
}
