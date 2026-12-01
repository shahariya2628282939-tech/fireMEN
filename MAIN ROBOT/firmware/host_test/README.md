# Host test for the UNO firmware (no hardware needed)

Compiles `uno_robot.ino` on your PC against a tiny fake Arduino and checks the
real logic: manual lease, link-loss failsafe, autopilot search/extinguish moves,
pump time limit and cool-down.

    cd firmware/host_test
    g++ -std=c++17 -Wall -Wextra -I. -o harness harness.cpp && ./harness

Expected last line: `ALL OK (0 failures)`.
It does not test the ESP32 sketch or any electronics.
