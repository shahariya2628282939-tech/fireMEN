import asyncio
import unittest

from server.control_bridge import ControlServerBridge
from server.mission_rules import (
    FIRE_GONE_SECONDS,
    NAVIGATION_UNSUPPORTED_MESSAGE,
    PumpMissionTracker,
    plan_mission,
)
from simulation.physics_env import PhysicsEnvironment
from simulation.robot_logic import EXTINGUISH_SECONDS, RobotLogic


class MissionPlanTests(unittest.TestCase):
    def test_stop_turns_everything_off_and_completes(self) -> None:
        plan = plan_mission("stop")
        self.assertEqual(plan.ack_status, "completed")
        self.assertEqual(
            [command["command"] for command in plan.commands],
            ["STOP", "PUMP_OFF"],
        )

    def test_stop_pump_completes(self) -> None:
        plan = plan_mission("stop_pump")
        self.assertEqual(plan.ack_status, "completed")
        self.assertEqual(plan.commands, ({"command": "PUMP_OFF"},))

    def test_start_pump_is_accepted_and_tracked(self) -> None:
        plan = plan_mission("start_pump")
        self.assertEqual(plan.ack_status, "accepted")
        self.assertTrue(plan.tracks_pump)
        self.assertEqual(plan.commands, ({"command": "PUMP_ON"},))

    def test_waypoint_missions_are_rejected_like_the_real_robot(self) -> None:
        for action in ("goto_waypoint", "return_home", "something_else", None):
            plan = plan_mission(action)
            self.assertEqual(plan.ack_status, "rejected")
            self.assertEqual(plan.ack_message, NAVIGATION_UNSUPPORTED_MESSAGE)
            self.assertEqual(plan.commands, ())
            self.assertLessEqual(len(plan.ack_message), 256)


class PumpMissionTrackerTests(unittest.TestCase):
    def test_completes_after_fire_is_gone(self) -> None:
        tracker = PumpMissionTracker()
        tracker.start("mission-1", now=0.0)
        self.assertIsNone(tracker.update(1.0, fire_active=True, pump_on=True))
        self.assertIsNone(
            tracker.update(1.0 + FIRE_GONE_SECONDS - 0.1, fire_active=False, pump_on=True)
        )
        completion = tracker.update(
            1.0 + FIRE_GONE_SECONDS + 0.1, fire_active=False, pump_on=True
        )
        self.assertIsNotNone(completion)
        self.assertEqual(completion.command_id, "mission-1")
        self.assertFalse(tracker.active)

    def test_completes_when_pump_stops_by_itself(self) -> None:
        tracker = PumpMissionTracker()
        tracker.start("mission-2", now=10.0)
        self.assertIsNone(tracker.update(11.0, fire_active=True, pump_on=False))
        completion = tracker.update(13.0, fire_active=True, pump_on=False)
        self.assertIsNotNone(completion)
        self.assertEqual(completion.message, "Pump stopped.")

    def test_cancel_and_idle_do_nothing(self) -> None:
        tracker = PumpMissionTracker()
        self.assertIsNone(tracker.update(5.0, fire_active=False, pump_on=False))
        tracker.start("mission-3", now=0.0)
        tracker.cancel()
        self.assertIsNone(tracker.update(100.0, fire_active=False, pump_on=False))


class ManualPumpTests(unittest.TestCase):
    def test_manual_pump_puts_out_a_close_fire(self) -> None:
        environment = PhysicsEnvironment()
        logic = RobotLogic()
        logic.set_mode("MANUAL", environment)
        robot = environment.robot
        environment.add_fire(robot.x, robot.y - 80)
        logic.set_manual_pump(True)
        for _ in range(int(EXTINGUISH_SECONDS / 0.05) + 10):
            logic.update(environment, 0.05)
        self.assertEqual(environment.active_fires(), [])

    def test_manual_pump_does_not_reach_a_far_fire(self) -> None:
        environment = PhysicsEnvironment()
        logic = RobotLogic()
        logic.set_mode("MANUAL", environment)
        robot = environment.robot
        environment.add_fire(robot.x, robot.y - 300)
        logic.set_manual_pump(True)
        for _ in range(200):
            logic.update(environment, 0.05)
        self.assertEqual(len(environment.active_fires()), 1)


class _FakeClient:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, object]]] = []

    async def emit(self, event: str, payload: dict[str, object]) -> None:
        self.emitted.append((event, payload))


MISSION_ID = "11111111-1111-4111-8111-111111111111"


class BridgeMissionTests(unittest.TestCase):
    def _bridge(self, handler_error: str | None = None):
        received: list[dict[str, object]] = []

        def handler(command: dict[str, object]) -> str | None:
            received.append(command)
            return handler_error

        bridge = ControlServerBridge(handler)
        bridge.client = _FakeClient()
        return bridge, received

    def test_waypoint_mission_is_rejected_with_a_clear_reason(self) -> None:
        bridge, received = self._bridge()
        asyncio.run(bridge._on_robot_mission({
            "command_id": MISSION_ID,
            "action": "goto_waypoint",
            "target_lat": 22.0,
            "target_lng": 91.0,
            "max_speed": 0.3,
        }))
        event, ack = bridge.client.emitted[0]
        self.assertEqual(event, "robot:mission:ack")
        self.assertEqual(ack["status"], "rejected")
        self.assertEqual(ack["command_id"], MISSION_ID)
        self.assertEqual(received, [])

    def test_start_pump_is_accepted_then_completed_when_fire_is_out(self) -> None:
        bridge, received = self._bridge()
        asyncio.run(bridge._on_robot_mission({
            "command_id": MISSION_ID,
            "action": "start_pump",
        }))
        self.assertEqual(received, [{"command": "PUMP_ON"}])
        self.assertEqual(bridge.client.emitted[0][1]["status"], "accepted")
        self.assertTrue(bridge._pump_mission.active)

        completion = bridge._pump_mission.update(
            1_000_000.0, fire_active=False, pump_on=True
        )
        self.assertEqual(completion.command_id, MISSION_ID)

    def test_start_pump_rejected_when_simulator_refuses(self) -> None:
        bridge, _ = self._bridge(handler_error="Switch to Manual mode first.")
        asyncio.run(bridge._on_robot_mission({
            "command_id": MISSION_ID,
            "action": "start_pump",
        }))
        ack = bridge.client.emitted[0][1]
        self.assertEqual(ack["status"], "rejected")
        self.assertEqual(ack["message"], "Switch to Manual mode first.")
        self.assertFalse(bridge._pump_mission.active)

    def test_stop_cancels_pump_mission(self) -> None:
        bridge, received = self._bridge()
        asyncio.run(bridge._on_robot_mission({
            "command_id": MISSION_ID,
            "action": "start_pump",
        }))
        asyncio.run(bridge._on_robot_mission({
            "command_id": "22222222-2222-4222-8222-222222222222",
            "action": "stop",
        }))
        self.assertFalse(bridge._pump_mission.active)
        self.assertEqual(bridge.client.emitted[-1][1]["status"], "completed")
        self.assertEqual(received[-2:], [{"command": "STOP"}, {"command": "PUMP_OFF"}])


if __name__ == "__main__":
    unittest.main()
