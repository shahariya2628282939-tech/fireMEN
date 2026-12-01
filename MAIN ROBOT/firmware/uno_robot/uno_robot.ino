/*
 * Fire-fighting robot — Arduino UNO controller (firmware v2)
 * ---------------------------------------------------------------------------
 * Role of this board: the "brain". It reads the 3 IR flame sensors, drives the
 * L298N motor driver, the nozzle servo and the pump (via TIP122), and talks to
 * the ESP32 gateway over the hardware UART (D0/D1 through the logic-level
 * converter).  The ESP32 is the only part that talks to Wi-Fi / the website.
 *
 * Logic is a 1:1 port of the Python simulator (fire-fighting-robot-demo/
 * simulation/robot_logic.py): same thresholds, same search/extinguish moves,
 * same servo sweeps. If the simulator works, this works the same way.
 *
 * !! WIRING NOTE: the ESP32 link uses D0 (RX) / D1 (TX). Unplug the D0 wire
 * !! (ESP32 TX2 -> converter -> UNO D0) while uploading a sketch over USB.
 *
 * UART protocol (9600 baud, ASCII lines ending in \n)
 *   ESP32 -> UNO : CMD,<STOP|FORWARD|BACKWARD|LEFT|RIGHT>[,<leaseMs>]
 *                  PUMP,<0|1>
 *                  MODE,<AUTO|MANUAL>
 *                  LINK,<0|1>     (1 = website connection alive, 0 = lost)
 *                  HB             (heartbeat, optional)
 *   UNO -> ESP32 : T,<right>,<front>,<left>,<pump 0/1>,<A|M>,<S|F|B|L|R>
 *                  (sensor values are raw 10-bit ADC, 0..1023; low = flame)
 *
 * Safety built into this sketch (independent of the website):
 *   - boots in MANUAL with everything off (set BOOT_MODE_AUTO 1 to change)
 *   - manual movement is a short "lease": it stops by itself if the ESP32 does
 *     not refresh the command (matches the server's 750 ms movement lease)
 *   - MANUAL + website link lost, or ESP32 silent for 3 s  -> motors+pump off
 *   - pump has a maximum continuous run time and a cool-down (protects the
 *     pump from running dry and the battery from draining)
 */

#include <Servo.h>

// ----------------------------- Settings -----------------------------------
#define BOOT_MODE_AUTO 0          // 0 = start in MANUAL (safe), 1 = start in AUTO
#define USE_PWM_SPEED 0           // see the note below
const uint8_t DRIVE_SPEED = 160;  // used only when USE_PWM_SPEED = 1

/*
 * NOTE about USE_PWM_SPEED: the Arduino Servo library takes over Timer1, which
 * disables analogWrite() on D9/D10. enA is on D10, so with the original pin map
 * motor A could only be fully ON/OFF while motor B (D5) would run at PWM speed
 * -> the robot would pull to one side. With USE_PWM_SPEED = 0 both sides are
 * driven fully ON, so it drives straight. If you want real speed control, move
 * the enA wire from D10 to D11 (change enA below) and set USE_PWM_SPEED 1.
 */

const unsigned long DEFAULT_LEASE_MS   = 750;
const unsigned long LINK_TIMEOUT_MS    = 3000;
const unsigned long TELEMETRY_EVERY_MS = 200;
const unsigned long PUMP_MAX_ON_MS     = 45000UL;
const unsigned long PUMP_COOLDOWN_MS   = 5000UL;

// ------------------------------- Pins -------------------------------------
const uint8_t enA = 10;
const uint8_t in1 = 9;
const uint8_t in2 = 8;
const uint8_t in3 = 7;
const uint8_t in4 = 6;
const uint8_t enB = 5;
const uint8_t ir_R = A0;
const uint8_t ir_F = A1;
const uint8_t ir_L = A2;
const uint8_t servoPin = A4;
const uint8_t pumpPin = A5;

// Thresholds (identical to simulation/hardware_pins.py, from the project PDF)
const int RIGHT_FIRE_THRESHOLD = 250;
const int FRONT_FIRE_THRESHOLD = 350;
const int LEFT_FIRE_THRESHOLD = 250;
const int RIGHT_SEARCH_THRESHOLD = 700;
const int FRONT_SEARCH_THRESHOLD = 800;
const int LEFT_SEARCH_THRESHOLD = 700;

const uint8_t SERVO_HOME = 90;
const uint8_t SERVO_MIN = 40;
const uint8_t SERVO_MAX = 140;
const uint8_t SERVO_STEP = 3;
const unsigned long SERVO_REFRESH_MS = 50;

const unsigned long REVERSE_MS = 100;
const unsigned long TURN_MS = 200;

// ------------------------------- State ------------------------------------
enum Mode : uint8_t { MODE_MANUAL, MODE_AUTO };
enum Move : uint8_t { MV_STOP, MV_FORWARD, MV_BACKWARD, MV_LEFT, MV_RIGHT };
enum Zone : uint8_t { ZONE_NONE, ZONE_RIGHT, ZONE_FRONT, ZONE_LEFT };
enum AutoState : uint8_t { AS_SEARCH, AS_MOTION, AS_EXTINGUISH };

Servo nozzle;
Mode mode = MODE_MANUAL;
Move currentMove = MV_STOP;
unsigned long moveLeaseUntil = 0;

bool pumpOn = false;
unsigned long pumpStartedAt = 0;
unsigned long pumpLockedUntil = 0;

int servoAngle = SERVO_HOME;
const uint8_t* sweepSeq = nullptr;
uint8_t sweepLen = 0;
uint8_t sweepIdx = 0;
uint8_t sweepStep = SERVO_STEP;
bool sweepActive = false;
unsigned long lastServoTick = 0;

AutoState autoState = AS_SEARCH;
Move motionMoves[2];
unsigned long motionDurations[2];
uint8_t motionLen = 0;
uint8_t motionIdx = 0;
unsigned long motionStepEnd = 0;

bool linkEverSeen = false;
bool websiteLinkUp = true;
unsigned long lastLinkAt = 0;
unsigned long lastTelemetryAt = 0;

char lineBuf[48];
uint8_t lineLen = 0;

// Servo sweep programs (same as _pump_servo_path in robot_logic.py)
const uint8_t SWEEP_SETUP[] = {140, 40, 95};
const uint8_t SWEEP_RIGHT[] = {SERVO_MIN, SERVO_HOME};
const uint8_t SWEEP_FRONT[] = {SERVO_MAX, SERVO_MIN, SERVO_HOME};
const uint8_t SWEEP_LEFT[] = {SERVO_MAX, SERVO_HOME};

// ----------------------------- Helpers ------------------------------------
static bool reached(unsigned long now, unsigned long target) {
  return (long)(now - target) >= 0;
}

static void setEnable(bool on) {
#if USE_PWM_SPEED
  analogWrite(enA, on ? DRIVE_SPEED : 0);
  analogWrite(enB, on ? DRIVE_SPEED : 0);
#else
  digitalWrite(enA, on ? HIGH : LOW);
  digitalWrite(enB, on ? HIGH : LOW);
#endif
}

// Pin pattern is identical to RobotLogic.pin_state() in the simulator.
static void setMove(Move m) {
  currentMove = m;
  bool a1 = false, a2 = false, b1 = false, b2 = false;
  switch (m) {
    case MV_FORWARD:  a1 = true;  b2 = true;  break;
    case MV_BACKWARD: a2 = true;  b1 = true;  break;
    case MV_LEFT:     a1 = true;  b1 = true;  break;
    case MV_RIGHT:    a2 = true;  b2 = true;  break;
    default: break;
  }
  digitalWrite(in1, a1);
  digitalWrite(in2, a2);
  digitalWrite(in3, b1);
  digitalWrite(in4, b2);
  setEnable(m != MV_STOP);
}

static void servoWrite(int angle) {
  servoAngle = constrain(angle, SERVO_MIN, SERVO_MAX + 5);
  nozzle.write(servoAngle);
}

static void startSweep(const uint8_t* seq, uint8_t len, uint8_t step) {
  sweepSeq = seq;
  sweepLen = len;
  sweepIdx = 0;
  sweepStep = step;
  sweepActive = true;
  lastServoTick = millis();
}

static void cancelSweep() {
  sweepActive = false;
  sweepSeq = nullptr;
}

// Returns true while a sweep is still running.
static bool serviceSweep(unsigned long now) {
  if (!sweepActive) return false;
  if (now - lastServoTick < SERVO_REFRESH_MS) return true;
  lastServoTick = now;
  int target = sweepSeq[sweepIdx];
  if (abs(target - servoAngle) <= sweepStep) {
    servoWrite(target);
    sweepIdx++;
    if (sweepIdx >= sweepLen) {
      sweepActive = false;
      return false;
    }
  } else {
    servoWrite(servoAngle + (target > servoAngle ? sweepStep : -sweepStep));
  }
  return true;
}

static void setPump(bool on) {
  unsigned long now = millis();
  if (on) {
    if (pumpOn) return;
    if (!reached(now, pumpLockedUntil)) return;  // cooling down
    pumpOn = true;
    pumpStartedAt = now;
    digitalWrite(pumpPin, HIGH);
  } else {
    if (!pumpOn) return;
    pumpOn = false;
    digitalWrite(pumpPin, LOW);
  }
}

static void allOff() {
  setMove(MV_STOP);
  setPump(false);
  cancelSweep();
  servoWrite(SERVO_HOME);
}

static void setMode(Mode m) {
  mode = m;
  allOff();
  autoState = AS_SEARCH;
  motionLen = 0;
}

static Zone flameZone(int r, int f, int l) {
  if (r < RIGHT_FIRE_THRESHOLD) return ZONE_RIGHT;
  if (f < FRONT_FIRE_THRESHOLD) return ZONE_FRONT;
  if (l < LEFT_FIRE_THRESHOLD) return ZONE_LEFT;
  return ZONE_NONE;
}

static void startMotion(Move first, unsigned long firstMs, Move second, unsigned long secondMs) {
  motionMoves[0] = first;
  motionDurations[0] = firstMs;
  motionMoves[1] = second;
  motionDurations[1] = secondMs;
  motionLen = 2;
  motionIdx = 0;
  autoState = AS_MOTION;
  setMove(first);
  motionStepEnd = millis() + firstMs;
}

// ----------------------------- Autopilot -----------------------------------
static void runAuto(unsigned long now, int r, int f, int l) {
  if (autoState == AS_EXTINGUISH) {
    setMove(MV_STOP);
    setPump(true);
    if (serviceSweep(now)) return;
    autoState = AS_SEARCH;  // sweep finished: look again right away
  }

  if (autoState == AS_MOTION) {
    if (reached(now, motionStepEnd)) {
      motionIdx++;
      if (motionIdx >= motionLen) {
        autoState = AS_SEARCH;
        setMove(MV_STOP);
      } else {
        setMove(motionMoves[motionIdx]);
        motionStepEnd = now + motionDurations[motionIdx];
      }
    }
    if (autoState == AS_MOTION) return;
  }

  Zone zone = flameZone(r, f, l);
  if (zone != ZONE_NONE) {
    setMove(MV_STOP);
    setPump(true);
    if (zone == ZONE_RIGHT) startSweep(SWEEP_RIGHT, sizeof(SWEEP_RIGHT), SERVO_STEP);
    else if (zone == ZONE_FRONT) startSweep(SWEEP_FRONT, sizeof(SWEEP_FRONT), SERVO_STEP);
    else startSweep(SWEEP_LEFT, sizeof(SWEEP_LEFT), SERVO_STEP);
    autoState = AS_EXTINGUISH;
    return;
  }

  setPump(false);
  if (r > RIGHT_FIRE_THRESHOLD && r <= RIGHT_SEARCH_THRESHOLD) {
    startMotion(MV_BACKWARD, REVERSE_MS, MV_RIGHT, TURN_MS);
  } else if (f >= FRONT_FIRE_THRESHOLD && f <= FRONT_SEARCH_THRESHOLD) {
    setMove(MV_FORWARD);
  } else if (l > LEFT_FIRE_THRESHOLD && l <= LEFT_SEARCH_THRESHOLD) {
    startMotion(MV_BACKWARD, REVERSE_MS, MV_LEFT, TURN_MS);
  } else {
    setMove(MV_STOP);
  }
}

// ----------------------------- Manual mode ---------------------------------
static void runManual(unsigned long now) {
  if (currentMove != MV_STOP && reached(now, moveLeaseUntil)) setMove(MV_STOP);

  if (pumpOn) {
    if (!sweepActive) startSweep(SWEEP_FRONT, sizeof(SWEEP_FRONT), SERVO_STEP);
    serviceSweep(now);
  } else if (sweepActive || servoAngle != SERVO_HOME) {
    cancelSweep();
    servoWrite(SERVO_HOME);
  }
}

// ----------------------------- UART protocol -------------------------------
static Move parseMove(const char* s) {
  if (!strcmp(s, "FORWARD")) return MV_FORWARD;
  if (!strcmp(s, "BACKWARD")) return MV_BACKWARD;
  if (!strcmp(s, "LEFT")) return MV_LEFT;
  if (!strcmp(s, "RIGHT")) return MV_RIGHT;
  return MV_STOP;
}

static void handleLine(char* line) {
  lastLinkAt = millis();
  linkEverSeen = true;

  char* cmd = strtok(line, ",");
  if (!cmd) return;
  char* arg1 = strtok(nullptr, ",");
  char* arg2 = strtok(nullptr, ",");

  if (!strcmp(cmd, "CMD") && arg1) {
    Move m = parseMove(arg1);
    if (m == MV_STOP) {
      setMove(MV_STOP);
    } else if (mode == MODE_MANUAL) {
      unsigned long lease = arg2 ? (unsigned long)atol(arg2) : DEFAULT_LEASE_MS;
      lease = constrain(lease, 200UL, 1500UL);
      setMove(m);
      moveLeaseUntil = millis() + lease;
    }  // movement is ignored in AUTO, same as the simulator
  } else if (!strcmp(cmd, "PUMP") && arg1) {
    setPump(arg1[0] == '1');
  } else if (!strcmp(cmd, "MODE") && arg1) {
    setMode(!strcmp(arg1, "AUTO") ? MODE_AUTO : MODE_MANUAL);
  } else if (!strcmp(cmd, "LINK") && arg1) {
    websiteLinkUp = arg1[0] == '1';
  }
  // "HB" and unknown lines only refresh lastLinkAt.
}

static void readSerial() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      lineBuf[lineLen] = '\0';
      if (lineLen > 0) handleLine(lineBuf);
      lineLen = 0;
    } else if (lineLen < sizeof(lineBuf) - 1) {
      lineBuf[lineLen++] = c;
    } else {
      lineLen = 0;  // overlong line: drop it
    }
  }
}

static char moveChar(Move m) {
  switch (m) {
    case MV_FORWARD: return 'F';
    case MV_BACKWARD: return 'B';
    case MV_LEFT: return 'L';
    case MV_RIGHT: return 'R';
    default: return 'S';
  }
}

static void sendTelemetry(int r, int f, int l) {
  Serial.print(F("T,"));
  Serial.print(r);
  Serial.print(',');
  Serial.print(f);
  Serial.print(',');
  Serial.print(l);
  Serial.print(',');
  Serial.print(pumpOn ? 1 : 0);
  Serial.print(',');
  Serial.print(mode == MODE_AUTO ? 'A' : 'M');
  Serial.print(',');
  Serial.println(moveChar(currentMove));
}

// ------------------------------- Arduino -----------------------------------
void setup() {
  Serial.begin(9600);

  pinMode(enA, OUTPUT);
  pinMode(in1, OUTPUT);
  pinMode(in2, OUTPUT);
  pinMode(in3, OUTPUT);
  pinMode(in4, OUTPUT);
  pinMode(enB, OUTPUT);
  pinMode(pumpPin, OUTPUT);
  digitalWrite(pumpPin, LOW);
  setMove(MV_STOP);

  nozzle.attach(servoPin);
  servoWrite(SERVO_HOME);

  // Servo self-test sweep at power-on (about 2 s), robot stays still.
  for (uint8_t i = 0; i < sizeof(SWEEP_SETUP); i++) {
    int target = SWEEP_SETUP[i];
    while (servoAngle != target) {
      int diff = target - servoAngle;
      servoWrite(abs(diff) <= 5 ? target : servoAngle + (diff > 0 ? 5 : -5));
      delay(SERVO_REFRESH_MS);
    }
  }
  servoWrite(SERVO_HOME);

#if BOOT_MODE_AUTO
  setMode(MODE_AUTO);
#else
  setMode(MODE_MANUAL);
#endif
  lastLinkAt = millis();
}

void loop() {
  unsigned long now = millis();
  readSerial();

  int r = analogRead(ir_R);
  int f = analogRead(ir_F);
  int l = analogRead(ir_L);

  // Failsafe: manual control without a live website link must not keep moving.
  bool linkLost = !websiteLinkUp || (linkEverSeen && now - lastLinkAt > LINK_TIMEOUT_MS);
  if (mode == MODE_MANUAL && linkLost) {
    setMove(MV_STOP);
    setPump(false);
  }

  // Pump protection (all modes).
  if (pumpOn && now - pumpStartedAt >= PUMP_MAX_ON_MS) {
    setPump(false);
    pumpLockedUntil = now + PUMP_COOLDOWN_MS;
  }

  if (mode == MODE_AUTO) runAuto(now, r, f, l);
  else runManual(now);

  if (now - lastTelemetryAt >= TELEMETRY_EVERY_MS) {
    lastTelemetryAt = now;
    sendTelemetry(r, f, l);
  }
}
