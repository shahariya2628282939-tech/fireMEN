"""Mission handling rules for the virtual robot.

These rules deliberately mirror the real robot's ESP32 gateway
(ss/firmware/esp32_gateway/esp32_gateway.ino) so that testing the website with
the simulator shows exactly what the physical robot will do:

* stop / stop_pump          -> done immediately, acknowledged "completed"
* start_pump                -> "accepted", then "completed" once the fire is gone
                               (or the pump stopped)
* goto_waypoint/return_home -> "rejected": this robot build has no compass, so it
                               cannot follow GPS waypoints

No Socket.IO or hardware imports here, so the module is easy to unit test.
"""

from dataclasses import dataclass

NAVIGATION_UNSUPPORTED_MESSAGE = (
    "Waypoint navigation is not supported by this robot build (no compass). "
    "Use manual or autopilot."
)
FIRE_GONE_SECONDS = 3.0
PUMP_STOPPED_GRACE_SECONDS = 2.5


@dataclass(frozen=True)
class MissionPlan:
    commands: tuple[dict[str, object], ...]
    ack_status: str  # "accepted" | "rejected" | "completed"
    ack_message: str | None = None
    tracks_pump: bool = False


def plan_mission(action: object) -> MissionPlan:
    if action == "stop":
        return MissionPlan(
            commands=({"command": "STOP"}, {"command": "PUMP_OFF"}),
            ack_status="completed",
        )
    if action == "stop_pump":
        return MissionPlan(
            commands=({"command": "PUMP_OFF"},),
            ack_status="completed",
        )
    if action == "start_pump":
        return MissionPlan(
            commands=({"command": "PUMP_ON"},),
            ack_status="accepted",
            tracks_pump=True,
        )
    return MissionPlan(
        commands=(),
        ack_status="rejected",
        ack_message=NAVIGATION_UNSUPPORTED_MESSAGE,
    )


@dataclass(frozen=True)
class MissionCompletion:
    command_id: str
    message: str


class PumpMissionTracker:
    """Decides when a start_pump mission is finished."""

    def __init__(self) -> None:
        self.command_id: str | None = None
        self._started_at = 0.0
        self._last_fire_at = 0.0

    @property
    def active(self) -> bool:
        return self.command_id is not None

    def start(self, command_id: str, now: float) -> None:
        self.command_id = command_id
        self._started_at = now
        self._last_fire_at = now

    def cancel(self) -> None:
        self.command_id = None

    def update(
        self,
        now: float,
        fire_active: bool,
        pump_on: bool,
    ) -> MissionCompletion | None:
        if self.command_id is None:
            return None
        if fire_active:
            self._last_fire_at = now

        message: str | None = None
        if now - self._last_fire_at > FIRE_GONE_SECONDS:
            message = "Fire no longer detected."
        elif not pump_on and now - self._started_at > PUMP_STOPPED_GRACE_SECONDS:
            message = "Pump stopped."
        if message is None:
            return None

        completion = MissionCompletion(self.command_id, message)
        self.command_id = None
        return completion
