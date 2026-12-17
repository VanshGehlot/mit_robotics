// MueKru wristband: a vibration motor and a small buzzer on an ESP32, driven over the USB cable.
// Arduino IDE: board "ESP32 Dev Module", 115200 baud. Wiring: docs/tap_wristband.md.
//
// Lines from the laptop (115200 baud, each ends with Enter):
//   ?        who are you        -> MUEKRU-BAND 1
//   N        not yet: one long tap and a low beep
//   R        right: two short soft taps, no beep
//   T        test: one short tap and a short beep
//   S        stop now
//   P<n>     strength, 0 to 255 (for example P180)
// Every command is answered with OK. The button on the band does the same as T.
//
// Safety: the motor is never on for more than 1.5 seconds in a row, whatever the laptop
// says. Low voltage only (3.3 V from the board). WiFi and Bluetooth stay off.

#include <WiFi.h>

// ---- pins (change here if you wire it differently) ----
const int PIN_MOTOR  = 25;   // to the transistor's base through a 1 k resistor. Never to the motor itself
const int PIN_BUZZER = 26;   // buzzer +
const int PIN_BUTTON = 27;   // test button to GND (the board's BOOT button, GPIO 0, also works)
const int PIN_BOOT   = 0;
const int PIN_LED    = 2;    // the board's own LED, on while the motor runs

// 1 = passive piezo (needs a tone; gives the low beep). 0 = active buzzer (beeps by itself
// at its own pitch when powered; it cannot beep "low").
#define BUZZER_PASSIVE 1

const int LOW_BEEP_HZ  = 220;
const int TEST_BEEP_HZ = 880;
const unsigned long MOTOR_MAX_MS = 1500;

struct Step { uint8_t motorPct; int beepHz; unsigned int ms; };   // motorPct: share of the set strength
const Step NOT_YET[] = { {100, LOW_BEEP_HZ, 450}, {100, 0, 250}, {0, 0, 0} };       // one long tap, low beep
const Step RIGHT[]   = { {55, 0, 110}, {0, 0, 130}, {55, 0, 110}, {0, 0, 0} };      // two short soft taps
const Step TEST[]    = { {100, TEST_BEEP_HZ, 200}, {0, 0, 0} };

int strength = 180;
const Step *seq = nullptr;
int seqAt = 0;
unsigned long stepEnds = 0, motorSince = 0;
String line;
bool lastButton = true;
unsigned long buttonAt = 0;

// ---- outputs ----
#if ESP_ARDUINO_VERSION_MAJOR >= 3
void motorSetup() { ledcAttach(PIN_MOTOR, 200, 8); }
void motorWrite(int duty) { ledcWrite(PIN_MOTOR, duty); }
#else
void motorSetup() { ledcSetup(0, 200, 8); ledcAttachPin(PIN_MOTOR, 0); }
void motorWrite(int duty) { ledcWrite(0, duty); }
#endif

void motor(int duty) {
  duty = constrain(duty, 0, 255);
  if (duty > 0 && motorSince == 0) motorSince = millis();
  if (duty == 0) motorSince = 0;
  motorWrite(duty);
  digitalWrite(PIN_LED, duty > 0 ? HIGH : LOW);
}

void beep(int hz) {
#if BUZZER_PASSIVE
  if (hz > 0) tone(PIN_BUZZER, hz); else noTone(PIN_BUZZER);
#else
  digitalWrite(PIN_BUZZER, hz > 0 ? HIGH : LOW);
#endif
}

void allOff() { seq = nullptr; motor(0); beep(0); }

void startStep() {
  const Step &s = seq[seqAt];
  if (s.ms == 0) { allOff(); return; }
  motor((int)((long)strength * s.motorPct / 100));
  beep(s.beepHz);
  stepEnds = millis() + s.ms;
}

void play(const Step *what) { allOff(); seq = what; seqAt = 0; startStep(); }

void handle(String cmd) {
  cmd.trim();
  if (cmd.length() == 0) return;
  char c = cmd.charAt(0);
  if (c == '?') { Serial.println("MUEKRU-BAND 1"); return; }
  if (c == 'N') play(NOT_YET);
  else if (c == 'R') play(RIGHT);
  else if (c == 'T') play(TEST);
  else if (c == 'S') allOff();
  else if (c == 'P') strength = constrain(cmd.substring(1).toInt(), 0, 255);
  else return;
  Serial.println("OK");
}

void setup() {
  WiFi.mode(WIFI_OFF);
  btStop();
  pinMode(PIN_LED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_BUTTON, INPUT_PULLUP);
  pinMode(PIN_BOOT, INPUT_PULLUP);
  motorSetup();
  allOff();
  Serial.begin(115200);
  delay(50);
  Serial.println();
  Serial.println("MUEKRU-BAND 1");
}

void loop() {
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n' || ch == '\r') { handle(line); line = ""; }
    else if (line.length() < 16) line += ch;
  }
  unsigned long now = millis();
  if (seq != nullptr && (long)(now - stepEnds) >= 0) { seqAt++; startStep(); }
  if (motorSince != 0 && now - motorSince > MOTOR_MAX_MS) allOff();   // never buzz on and on

  bool up = digitalRead(PIN_BUTTON) && digitalRead(PIN_BOOT);
  if (up != lastButton && now - buttonAt > 40) {
    buttonAt = now;
    lastButton = up;
    if (!up) play(TEST);
  }
}
