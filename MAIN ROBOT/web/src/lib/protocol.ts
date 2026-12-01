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
export type RobotMovement = "STOP" | "FORWARD" | "BACKWARD" | "LEFT" | "RIGHT";
export type MissionAction =
  | "goto_waypoint"
  | "stop"
  | "start_pump"
  | "stop_pump"
  | "return_home";

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export interface RobotMissionAck {
  command_id: string;
  robot_id: string;
  status: "accepted" | "rejected" | "completed";
  message?: string;
}

export interface TelemetryUpdate {
  robotId: string;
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
  receivedAt: number;
  movement?: RobotMovement;
  simulated?: boolean;
  deviceId?: string;
  heading?: number | null;
  speed?: number;
  battery?: number | null;
  fireDetected?: boolean;
  fireLocation?: Coordinates | null;
  status?: string;
  timestamp?: string;
  route?: Coordinates[] | null;
}

export interface RobotStatus {
  robotId: string;
  connected: boolean;
  lastTelemetryAt: number | null;
  simulated?: boolean;
  deviceId?: string;
}
