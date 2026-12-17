// MueKru wristband on a Seeed Studio Wio Terminal (SAMD51), driven over the USB cable.
// Same serial protocol as firmware/muekru_band (the ESP32 version), so the laptop side
// (app/band.py) works unchanged.
//
// Arduino IDE: add the Seeed SAMD boards (Boards Manager URL
//   https://files.seeedstudio.com/arduino/package_seeeduino_boards_index.json),
//   pick board "Seeeduino Wio Terminal", then Upload. 115200 baud.
// If the upload cannot find the board: slide the power switch down twice quickly
// (the blue light pulses), then upload again.
//
// Lines from the laptop (115200 baud, each ends with Enter):
//   ?        who are you        -> MUEKRU-BAND 1
//   N        not yet: one long tap and a low beep
//   R        right: two short soft taps, no beep
//   T        test: one short tap and a short beep
//   S        stop now
//   P<n>     strength, 0 to 255 (for example P180)
// Every command is answered with OK. Buttons A, B or C on top do the same as T.
//
// Wiring: the coin motor goes on the RIGHT Grove port (the one next to the 5-way
// switch): Grove yellow = D0 -> 1 k resistor -> NPN transistor base (e.g. 2N2222);
// transistor emitter -> Grove black (GND); motor between Grove red (3.3 V) and the
// transistor collector; a diode (1N4148) across the motor, stripe to 3.3 V.
// Never connect the motor straight to D0.
//
// Safety: the motor is never on for more than 1.5 seconds in a row, whatever the laptop
// says. Low voltage only (3.3 V). The Wio's Wi-Fi chip is not used.

#define USE_SCREEN 1   // 0 = leave the screen off (if the TFT library is missing)

#if USE_SCREEN
#include <TFT_eSPI.h>
TFT_eSPI tft;
#endif

// ---- pins (change here if you wire it differently) ----
const int BAND_MOTOR  = D0;            // right Grove port, yellow wire, to the transistor
const int BAND_BUZZER = WIO_BUZZER;    // built-in passive buzzer
const int BAND_LED    = LED_BUILTIN;   // the small blue light under the board, on while the motor runs

const int LOW_BEEP_HZ  = 220;
const int TEST_BEEP_HZ = 880;
const unsigned long MOTOR_MAX_MS = 1500;
const unsigned long PWM_PERIOD_US = 5000;   // 200 Hz software PWM for the strength setting

struct Step { uint8_t motorPct; int beepHz; unsigned int ms; };   // motorPct: share of the set strength
const Step NOT_YET[] = { {100, LOW_BEEP_HZ, 450}, {100, 0, 250}, {0, 0, 0} };       // one long tap, low beep
const Step RIGHT[]   = { {55, 0, 110}, {0, 0, 130}, {55, 0, 110}, {0, 0, 0} };      // two short soft taps
const Step TEST[]    = { {100, TEST_BEEP_HZ, 200}, {0, 0, 0} };

int strength = 180;
int duty = 0;                  // 0..255, applied by software PWM in loop()
const Step *seq = nullptr;
int seqAt = 0;
unsigned long stepEnds = 0, motorSince = 0;
String line;
bool lastButton = true;
unsigned long buttonAt = 0;

// ---- screen ----
// Big word for what the band just did; it goes back to "Ready" after a moment.
unsigned long shownAt = 0;
bool showingIdle = true;
void show(const char *big, uint16_t colour) {
  showingIdle = (strcmp(big, "Ready") == 0);
  shownAt = millis();
#if USE_SCREEN
  tft.fillRect(0, 80, 320, 90, TFT_BLACK);
  tft.setTextColor(colour, TFT_BLACK);
  tft.setTextSize(4);
  tft.drawString(big, 20, 105);
#endif
}

void screenSetup() {
#if USE_SCREEN
  tft.begin();
  tft.setRotation(3);
  tft.fillScreen(TFT_BLACK);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.setTextSize(2);
  tft.drawString("MueKru band", 20, 20);
  tft.setTextSize(1);
  tft.drawString("The laptop sends: Right / Not yet.", 20, 190);
  tft.drawString("Buttons A, B or C on top = test tap.", 20, 205);
  show("Ready", TFT_GREEN);
#endif
}

// ---- outputs ----
void motor(int d) {
  d = constrain(d, 0, 255);
  if (d > 0 && motorSince == 0) motorSince = millis();
  if (d == 0) { motorSince = 0; digitalWrite(BAND_MOTOR, LOW); }
  duty = d;
  digitalWrite(BAND_LED, d > 0 ? HIGH : LOW);
}

bool toneOn = false;
void beep(int hz) {
  // On the SAMD51, noTone() before any tone() can hang the board, so only stop a tone that runs.
  if (hz > 0) { tone(BAND_BUZZER, hz); toneOn = true; }
  else if (toneOn) { noTone(BAND_BUZZER); toneOn = false; }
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
  if (c == 'N') { play(NOT_YET); show("Not yet", TFT_ORANGE); }
  else if (c == 'R') { play(RIGHT); show("Right!", TFT_GREEN); }
  else if (c == 'T') { play(TEST); show("Test tap", TFT_CYAN); }
  else if (c == 'S') { allOff(); show("Stopped", TFT_LIGHTGREY); }
  else if (c == 'P') strength = constrain(cmd.substring(1).toInt(), 0, 255);
  else return;
  Serial.println("OK");
}

void setup() {
  Serial.begin(115200);          // first, so the laptop can always talk to the band
  pinMode(BAND_LED, OUTPUT);
  pinMode(BAND_MOTOR, OUTPUT);
  pinMode(BAND_BUZZER, OUTPUT);
  pinMode(WIO_KEY_A, INPUT_PULLUP);
  pinMode(WIO_KEY_B, INPUT_PULLUP);
  pinMode(WIO_KEY_C, INPUT_PULLUP);
  allOff();
  screenSetup();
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

  // software PWM: on for duty/255 of each 5 ms period
  if (duty >= 255) digitalWrite(BAND_MOTOR, HIGH);
  else if (duty > 0) digitalWrite(BAND_MOTOR, (micros() % PWM_PERIOD_US) < (PWM_PERIOD_US * (unsigned long)duty / 255) ? HIGH : LOW);

  bool up = digitalRead(WIO_KEY_A) && digitalRead(WIO_KEY_B) && digitalRead(WIO_KEY_C);
  if (up != lastButton && now - buttonAt > 40) {
    buttonAt = now;
    lastButton = up;
    if (!up) { play(TEST); show("Test tap", TFT_CYAN); }
  }
  if (!showingIdle && now - shownAt > 2500) show("Ready", TFT_GREEN);
}
