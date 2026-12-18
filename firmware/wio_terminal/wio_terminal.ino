// Wio Terminal trainee display for MueKru (firmware 2).
// Board: "Seeed Wio Terminal" (install the "Seeed SAMD Boards" package in Arduino IDE)
//
// The device joins the venue Wi-Fi (2.4 GHz only, WPA2) and polls
//   GET http://<SERVER_HOST>:<SERVER_PORT>/api/device/wio/poll?id=wio-1&fw=2&rssi=..&uptime=..
// every ~700 ms. The answer carries the step of the trainee this Wio is
// assigned to (assigned from the trainer's /devices page), and the screen shows
// the lesson title, Step n / total and the step description.
//
// New in firmware 2:
//   * Messages. When the hand check or the trainer has something to say, the
//     answer carries "alert", "alert_id" and "alert_level". The screen shows the
//     line in a coloured band and the buzzer sounds once for each new message:
//     level 2 (a problem) three short beeps, level 1 (a hint) two, level 3 (praise) one.
//   * Two buttons, sent to the trainer with the next poll. They never tick a step.
//       top left  (KEY C): "I need help"
//       top right (KEY A): "Done, please check"
//   * The 5-way switch left/right moves the trainee one step back or on ("&nav=-1" / "&nav=1").
//     Firmware 3 keeps the poll open, so the web, the Wio and the hand check stay in step.
//   * The Wi-Fi name, password and the laptop's address live in secrets.h, which
//     is never put in the repository. Copy secrets.example.h to secrets.h first.
//
// Open Serial Monitor at 115200 baud for verbose Wi-Fi and HTTP diagnostics.

#include <rpcWiFi.h>
#include "TFT_eSPI.h"

// ----- Configuration: WIFI_SSID, WIFI_PASSWORD, SERVER_HOST, SERVER_PORT -----
// Copy secrets.example.h to secrets.h and fill it in. secrets.h stays on your laptop.
#include "secrets.h"

const char* DEVICE_ID = "wio-1";
const int FIRMWARE = 3;

const unsigned long POLL_INTERVAL_MS = 700;
const unsigned long POLL_CONNECT_TIMEOUT_MS = 200;
const unsigned long POLL_WAIT_SECONDS = 15;   // firmware 3: the server holds the poll this long
const unsigned long HTTP_TIMEOUT_MS = 20000;  // longer than POLL_WAIT_SECONDS; the screen changes at once
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 20000;
const unsigned long WIFI_RETRY_INTERVAL_MS = 10000;

TFT_eSPI tft = TFT_eSPI();

unsigned long lastPoll = 0;
unsigned long lastReconnectAttempt = 0;
unsigned long wifiConnectStarted = 0;
bool serverOnline = false;
bool wifiPage = false;
bool manualReconnectRequested = false;
bool wifiConnecting = false;
unsigned long lastWifiPageDraw = 0;

struct ScreenState {
  bool assigned = false;
  bool online = false;
  String trainee;
  String action;
  String description;
  int step = 0;
  int total = 0;
  String alert;        // a short line from the hand check or the trainer, "" when none
  int alertId = 0;     // changes with every new line, so the buzzer sounds once
  int alertLevel = 0;  // 1 hint, 2 problem, 3 praise
  bool rehearsal = false;
  bool done = false;   // the trainee has finished the last step of this lesson
};

WiFiClient pollClient;
String pollResponse;
bool pollInProgress = false;
bool pollResultReady = false;
bool pollResultOk = false;
bool pollSendingButton = false;
bool pollSendingNav = false;
unsigned long pollStartedAt = 0;
unsigned long pollLastDataAt = 0;
ScreenState pollResult;

ScreenState shown;
bool hasShown = false;

int lastBeepedAlert = 0;
const char* pendingButton = "";   // "help" or "done", sent with the next poll
int pendingNav = 0;               // -1 previous step, +1 next step, sent with the next poll
bool keyAWasDown = false;
bool keyBWasDown = false;
bool keyCWasDown = false;
bool keyLeftWasDown = false;
bool keyRightWasDown = false;
bool doneFlash = false;
unsigned long doneFlashUntil = 0;

void readButtons();
void drawDoneFlash();

// ---------------------------------------------------------------- Wi-Fi

const char* wifiStatusName(wl_status_t s) {
  switch (s) {
    case WL_IDLE_STATUS:      return "IDLE";
    case WL_NO_SSID_AVAIL:    return "NO_SSID_AVAIL (network not found)";
    case WL_CONNECTED:        return "CONNECTED";
    case WL_CONNECT_FAILED:   return "CONNECT_FAILED (wrong password?)";
    case WL_CONNECTION_LOST:  return "CONNECTION_LOST";
    case WL_DISCONNECTED:     return "DISCONNECTED";
    default:                  return "OTHER";
  }
}

// rpcWiFi (eRPC) uses the ESP32 wifi_auth_mode_t numbering
const char* authModeName(int mode) {
  switch (mode) {
    case 0:  return "OPEN";
    case 1:  return "WEP";
    case 2:  return "WPA_PSK";
    case 3:  return "WPA2_PSK";
    case 4:  return "WPA_WPA2_PSK";
    case 5:  return "WPA2_ENTERPRISE";
    case 6:  return "WPA3_PSK";
    case 7:  return "WPA2_WPA3_PSK";
    case 8:  return "WAPI_PSK";
    case 9:  return "WPA3_ENT_192";
    default: return "UNKNOWN";
  }
}

void scanWiFi() {
  Serial.println("[wifi] scanning for 2.4 GHz networks...");
  unsigned long t0 = millis();
  int n = WiFi.scanNetworks();
  Serial.printf("[wifi] scan returned %d network(s) in %lu ms\n", n, millis() - t0);

  if (n <= 0) {
    Serial.println("[wifi] no networks found - is the AP 2.4 GHz and in range?");
    return;
  }

  bool found = false;
  for (int i = 0; i < n; i++) {
    String ssid = WiFi.SSID(i);
    int rssi = WiFi.RSSI(i);
    int enc = (int)WiFi.encryptionType(i);
    Serial.printf("[wifi]   %2d: '%s'  %d dBm  enc=%d (%s)\n", i + 1, ssid.c_str(), rssi, enc, authModeName(enc));
    if (WiFi.SSID(i) == WIFI_SSID) {
      Serial.print("Found ");
      Serial.print(WiFi.SSID(i));
      Serial.print(" | RSSI: ");
      Serial.print(WiFi.RSSI(i));
      Serial.print(" dBm | encType: ");
      Serial.print((int)WiFi.encryptionType(i));
      Serial.print(" (");
      Serial.print(authModeName((int)WiFi.encryptionType(i)));
      Serial.println(")");
      found = true;
    }
  }

  if (found) {
    Serial.printf("[wifi] target SSID '%s' found in scan\n", WIFI_SSID);
  } else {
    Serial.printf("[wifi] target SSID '%s' NOT found - check spelling and that it is 2.4 GHz\n", WIFI_SSID);
  }
}

bool connectWiFi() {
  Serial.println();
  Serial.println("[wifi] ---- connecting ----");

  tft.setTextSize(2);
  tft.setTextColor(TFT_YELLOW, TFT_BLACK);
  tft.fillRect(0, 0, 320, 240, TFT_BLACK);
  tft.drawString("Wi-Fi scanning...", 10, 60);

  WiFi.mode(WIFI_STA);
  Serial.println("[wifi] mode set to STA");
  delay(100);

  scanWiFi();

  tft.fillRect(0, 0, 320, 240, TFT_BLACK);
  tft.drawString("Wi-Fi connecting...", 10, 60);

  // Reset the radio state left over from the scan before starting a connect
  WiFi.disconnect();
  delay(200);

  Serial.println("[wifi] calling WiFi.begin()...");
  unsigned long t0 = millis();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[wifi] WiFi.begin() returned after %lu ms\n", millis() - t0);

  wl_status_t last = (wl_status_t)-1;
  unsigned long lastReport = 0;
  while (millis() - t0 < WIFI_CONNECT_TIMEOUT_MS) {
    wl_status_t st = WiFi.status();
    unsigned long now = millis();
    if (st != last) {
      Serial.printf("[wifi] +%lu ms: status = %d (%s)\n", now - t0, (int)st, wifiStatusName(st));
      last = st;
      lastReport = now;
    } else if (now - lastReport >= 2000) {
      Serial.printf("[wifi] +%lu ms: still %s\n", now - t0, wifiStatusName(st));
      lastReport = now;
    }
    if (st == WL_CONNECTED) break;
    delay(250);
  }

  wl_status_t finalStatus = WiFi.status();
  if (finalStatus == WL_CONNECTED) {
    Serial.printf("[wifi] CONNECTED in %lu ms\n", millis() - t0);
    Serial.print("[wifi] IP: ");
    Serial.println(WiFi.localIP());
    Serial.printf("[wifi] RSSI: %d dBm\n", WiFi.RSSI());
    tft.fillRect(0, 0, 320, 240, TFT_BLACK);
    tft.setTextSize(2);
    tft.setTextColor(TFT_WHITE, TFT_BLACK);
    tft.drawString("Waiting for trainer...", 10, 100);
    return true;
  }

  Serial.printf("[wifi] FAILED after %lu ms, status = %d (%s)\n",
                millis() - t0, (int)finalStatus, wifiStatusName(finalStatus));
  if (finalStatus == WL_NO_SSID_AVAIL) {
    Serial.println("[wifi] hint: Wio Terminal only supports 2.4 GHz networks");
  } else if (finalStatus == WL_CONNECT_FAILED) {
    Serial.println("[wifi] hint: double-check the password");
  } else if (finalStatus == WL_DISCONNECTED) {
    Serial.println("[wifi] hint: association failed - wrong password, or the AP needs WPA2-Personal");
    Serial.println("[wifi] hint: if the AP is WPA3-only / enterprise / captive-portal, the Wio Terminal cannot join it");
    Serial.println("[wifi] hint: test with a phone hotspot (2.4 GHz, WPA2) to isolate AP vs firmware");
  } else {
    Serial.println("[wifi] hint: if the status never changes, the RTL8720 Wi-Fi firmware may need updating");
  }

  tft.fillScreen(TFT_RED);
  tft.setTextSize(2);
  tft.setTextColor(TFT_WHITE, TFT_RED);
  tft.drawString("Wi-Fi failed", 10, 60);
  tft.setTextSize(1);
  tft.drawString(wifiStatusName(finalStatus), 10, 88);
  return false;
}

// Start a reconnect without scanning or waiting for association to finish.
// The main loop remains free to read buttons while rpcWiFi reconnects.
void beginWiFiReconnect() {
  lastReconnectAttempt = millis();
  wifiConnectStarted = lastReconnectAttempt;
  wifiConnecting = true;
  Serial.println("[wifi] starting reconnect");
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

// ---------------------------------------------------------------- HTTP + JSON

// Position of the value after "key": in a JSON object, or -1.
int findKey(const String& body, const char* key) {
  String needle = String("\"") + key + "\":";
  int idx = body.indexOf(needle);
  if (idx < 0) return -1;
  int pos = idx + needle.length();
  while (pos < (int)body.length() && (body[pos] == ' ' || body[pos] == '\t')) pos++;
  return pos;
}

bool jsonString(const String& body, const char* key, String& out) {
  int pos = findKey(body, key);
  if (pos < 0 || pos >= (int)body.length() || body[pos] != '"') return false;
  pos++;
  String value = "";
  while (pos < (int)body.length()) {
    char c = body[pos++];
    if (c == '"') {
      out = value;
      return true;
    }
    if (c == '\\' && pos < (int)body.length()) {
      char e = body[pos++];
      switch (e) {
        case 'n': value += ' '; break;  // keep everything on one line
        case 't': value += ' '; break;
        case 'r': break;
        case 'u':
          if (pos + 4 <= (int)body.length()) pos += 4;
          value += '?';
          break;
        default: value += e; break;     // \" \\ \/
      }
    } else {
      value += c;
    }
  }
  out = value;
  return true;
}

bool jsonInt(const String& body, const char* key, int& out) {
  int pos = findKey(body, key);
  if (pos < 0) return false;
  bool neg = false;
  if (pos < (int)body.length() && body[pos] == '-') {
    neg = true;
    pos++;
  }
  if (pos >= (int)body.length() || body[pos] < '0' || body[pos] > '9') return false;
  long v = 0;
  while (pos < (int)body.length() && body[pos] >= '0' && body[pos] <= '9') {
    v = v * 10 + (body[pos] - '0');
    pos++;
  }
  out = (int)(neg ? -v : v);
  return true;
}

bool jsonBool(const String& body, const char* key, bool& out) {
  int pos = findKey(body, key);
  if (pos < 0) return false;
  if (body.startsWith("true", pos)) { out = true; return true; }
  if (body.startsWith("false", pos)) { out = false; return true; }
  return false;
}

// Start the request. Only TCP connect is synchronous, and it is bounded by a
// short timeout; response bytes are collected by servicePoll() over later loops.
void startPoll() {
  pollResponse = "";
  pollStartedAt = millis();
  pollLastDataAt = pollStartedAt;
  pollSendingButton = strlen(pendingButton) > 0;
  pollSendingNav = pendingNav != 0;
  if (!pollClient.connect(SERVER_HOST, SERVER_PORT, POLL_CONNECT_TIMEOUT_MS)) {
    pollClient.stop();
    pollInProgress = false;
    pollResultReady = true;
    pollResultOk = false;
    return;
  }

  String path = String("/api/device/wio/poll?id=") + DEVICE_ID + "&fw=" + String(FIRMWARE) +
                "&rssi=" + String(WiFi.RSSI()) + "&uptime=" + String(millis() / 1000) +
                "&wait=" + String(POLL_WAIT_SECONDS);
  if (pollSendingButton) {
    path += String("&btn=") + pendingButton;
  }
  if (pollSendingNav) {
    path += String("&nav=") + String(pendingNav);
  }
  pollClient.print(String("GET ") + path + " HTTP/1.1\r\n");
  pollClient.print(String("Host: ") + SERVER_HOST + "\r\n");
  pollClient.print("Connection: close\r\n\r\n");
  pollInProgress = true;
}

bool pollResponseHasFullBody() {
  int bodyStart = pollResponse.indexOf("\r\n\r\n");
  if (bodyStart < 0) return false;
  int lengthAt = pollResponse.indexOf("Content-Length:");
  if (lengthAt < 0 || lengthAt > bodyStart) return false;
  int valueAt = lengthAt + 15;
  int lineEnd = pollResponse.indexOf("\r\n", valueAt);
  if (lineEnd < 0) return false;
  int contentLength = pollResponse.substring(valueAt, lineEnd).toInt();
  return contentLength >= 0 && pollResponse.length() >= (unsigned)(bodyStart + 4 + contentLength);
}

void finishPoll() {
  pollResult = ScreenState();
  pollResultOk = false;
  int bodyStart = pollResponse.indexOf("\r\n\r\n");
  if (bodyStart >= 0 && pollResponse.startsWith("HTTP/1.1 200") && pollResponseHasFullBody()) {
    String body = pollResponse.substring(bodyStart + 4);
    jsonBool(body, "assigned", pollResult.assigned);
    jsonString(body, "trainee", pollResult.trainee);
    jsonString(body, "action", pollResult.action);
    jsonString(body, "description", pollResult.description);
    jsonInt(body, "step", pollResult.step);
    jsonInt(body, "total", pollResult.total);
    jsonString(body, "alert", pollResult.alert);
    jsonInt(body, "alert_id", pollResult.alertId);
    jsonInt(body, "alert_level", pollResult.alertLevel);
    jsonBool(body, "rehearsal", pollResult.rehearsal);
    jsonBool(body, "done", pollResult.done);
    pollResultOk = true;
    if (pollSendingButton) pendingButton = "";
    if (pollSendingNav) pendingNav = 0;
  }
  pollClient.stop();
  pollInProgress = false;
  pollResultReady = true;
}

// Drain only the currently available bytes; never wait for the server here.
void servicePoll() {
  if (!pollInProgress) return;
  while (pollClient.available()) {
    int ch = pollClient.read();
    if (ch < 0) break;
    pollResponse += (char)ch;
    pollLastDataAt = millis();
  }
  if (pollResponseHasFullBody() || !pollClient.connected() ||
      millis() - pollLastDataAt >= HTTP_TIMEOUT_MS ||
      millis() - pollStartedAt >= HTTP_TIMEOUT_MS) {
    finishPoll();
  }
}

// ---------------------------------------------------------------- screen

// Draws `text` cut to `maxW` pixels with "..." when it is too long (the default
// TFT font is ASCII only, so no typographic ellipsis).
String fitText(const String& text, int maxW) {
  if (tft.textWidth(text) <= maxW) return text;
  String base = text;
  while (base.length() > 1 && tft.textWidth(base + "...") > maxW) {
    base.remove(base.length() - 1);
  }
  return base + "...";
}

// Word-wraps `text` into the box (x, y, maxW) at most maxLines tall.
void drawWrapped(const String& text, int x, int y, int maxW, int lineH, int maxLines) {
  String line = "";
  int lines = 0;
  int pos = 0;
  int len = text.length();
  while (pos < len && lines < maxLines) {
    while (pos < len && text[pos] == ' ') pos++;
    int sp = text.indexOf(' ', pos);
    String word = (sp < 0) ? text.substring(pos) : text.substring(pos, sp);
    pos = (sp < 0) ? len : sp + 1;
    if (word.length() == 0) continue;
    String candidate = line.length() ? line + " " + word : word;
    if (tft.textWidth(candidate) <= maxW) {
      line = candidate;
    } else {
      if (line.length()) {
        tft.drawString(line, x, y + lines * lineH);
        lines++;
        if (lines >= maxLines) return;
      }
      line = fitText(word, maxW);
    }
  }
  if (line.length() && lines < maxLines) {
    tft.drawString(line, x, y + lines * lineH);
  }
}

// Shown once the trainee has finished the last step of the lesson.
void drawDoneScreen(const ScreenState& s) {
  tft.fillScreen(TFT_BLACK);
  tft.setTextDatum(MC_DATUM);

  // a green badge with a white tick
  const int cx = 160, cy = 82, r = 34;
  tft.fillCircle(cx, cy, r, TFT_DARKGREEN);
  for (int w = -3; w <= 3; w++) {
    tft.drawLine(cx - 16, cy + w, cx - 4, cy + 12 + w, TFT_WHITE);
    tft.drawLine(cx - 4, cy + 12 + w, cx + 18, cy - 12 + w, TFT_WHITE);
  }

  tft.setTextSize(4);
  tft.setTextColor(TFT_GREEN, TFT_BLACK);
  tft.drawString("DONE", cx, 140);
  tft.setTextSize(2);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  String line = s.total > 0 ? String("All ") + s.total + " steps finished" : String("Finished");
  tft.drawString(fitText(line, 304), cx, 172);
  tft.setTextSize(1);
  tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
  tft.drawString(fitText(s.action, 304), cx, 198);
  tft.setTextColor(TFT_DARKGREY, TFT_BLACK);
  tft.drawString("LEFT: back to last step   B: Wi-Fi", cx, 226);
  tft.setTextDatum(TL_DATUM);
}

// A quick confirmation shown when the trainee presses the physical Done button.
void drawDoneFlash() {
  tft.fillScreen(TFT_GREEN);
  const int cx = 160, cy = 120;
  for (int w = -7; w <= 7; w++) {
    tft.drawLine(cx - 38, cy + w, cx - 10, cy + 28 + w, TFT_WHITE);
    tft.drawLine(cx - 10, cy + 28 + w, cx + 48, cy - 34 + w, TFT_WHITE);
  }
}

void drawScreen(const ScreenState& s) {
  tft.fillScreen(TFT_BLACK);

  if (!s.assigned) {
    tft.setTextDatum(MC_DATUM);
    tft.setTextSize(2);
    tft.setTextColor(TFT_WHITE, TFT_BLACK);
    tft.drawString("Not assigned", 160, 90);
    tft.drawString("to a trainee yet", 160, 118);
    tft.setTextSize(1);
    tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
    tft.drawString("Drag this Wio onto a trainee in Device hub", 160, 160);
    tft.setTextColor(s.online ? TFT_GREEN : TFT_RED, TFT_BLACK);
    tft.drawString(s.online ? "Server online" : "Server offline", 160, 186);
    tft.setTextColor(TFT_DARKGREY, TFT_BLACK);
    tft.drawString(String("ID: ") + DEVICE_ID, 160, 208);
    tft.drawString("B: Wi-Fi status", 160, 226);
    tft.setTextDatum(TL_DATUM);
    return;
  }

  tft.setTextDatum(TL_DATUM);

  // Finished the last step: the whole screen is the Done page.
  if (s.done) {
    drawDoneScreen(s);
    return;
  }

  // A message from the hand check or the trainer takes the whole screen until it ends.
  if (s.alert.length() > 0 && s.alertId != 0) {
    uint16_t band = s.alertLevel >= 3 ? TFT_DARKGREEN : (s.alertLevel == 2 ? TFT_RED : TFT_ORANGE);
    uint16_t ink = s.alertLevel == 1 ? TFT_BLACK : TFT_WHITE;
    tft.fillRect(0, 0, 320, 170, band);
    tft.setTextSize(1);
    tft.setTextColor(ink, band);
    tft.drawString(s.alertLevel >= 3 ? "FROM YOUR TRAINER" : (s.alertLevel == 2 ? "CHECK" : "HINT"), 10, 10);
    tft.setTextSize(3);
    drawWrapped(s.alert, 10, 30, 300, 32, 4);
    tft.setTextSize(2);
    tft.setTextColor(TFT_CYAN, TFT_BLACK);
    tft.drawString(String("Step ") + s.step + " / " + s.total, 8, 180);
    tft.setTextSize(1);
    tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
    tft.drawString(fitText(s.description, 304), 8, 204);
    tft.setTextColor(s.online ? TFT_GREEN : TFT_RED, TFT_BLACK);
    tft.drawString(s.online ? "online" : "server offline", 8, 226);
    tft.setTextColor(TFT_DARKGREY, TFT_BLACK);
    tft.drawString("B: Wi-Fi", 260, 226);
    return;
  }

  // Keep the trainee view focused on the current instruction. Connection
  // details are available on the separate Wi-Fi screen (KEY B).
  tft.setTextDatum(TL_DATUM);
  // Header: lesson title on the left, "Step n/total" on the right.
  tft.setTextSize(2);
  String stepLabel = s.total > 0 ? String("Step ") + s.step + "/" + s.total : String("");
  int stepW = stepLabel.length() ? tft.textWidth(stepLabel) : 0;
  if (stepW) {
    tft.setTextColor(TFT_CYAN, TFT_BLACK);
    tft.setTextDatum(TR_DATUM);
    tft.drawString(stepLabel, 308, 12);
    tft.setTextDatum(TL_DATUM);
  }
  tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
  tft.drawString(fitText(s.action, 296 - stepW - (stepW ? 12 : 0)), 12, 12);
  tft.drawFastHLine(12, 38, 296, TFT_DARKGREY);

  tft.setTextSize(3);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  drawWrapped(s.description, 12, 54, 296, 38, 4);
  tft.setTextSize(1);
  tft.setTextColor(TFT_DARKGREY, TFT_BLACK);
  tft.drawString("B: Wi-Fi status   C: help   A: done", 54, 226);
}

void drawWifiScreen() {
  lastWifiPageDraw = millis();
  tft.fillScreen(TFT_BLACK);
  tft.setTextDatum(TL_DATUM);
  tft.setTextSize(2);
  tft.setTextColor(TFT_CYAN, TFT_BLACK);
  tft.drawString("Wi-Fi status", 10, 8);

  bool connected = WiFi.status() == WL_CONNECTED;
  tft.setTextSize(1);
  tft.setTextColor(connected ? TFT_GREEN : TFT_RED, TFT_BLACK);
  const char* wifiLabel = connected ? "Connected" : (wifiConnecting ? "Connecting..." : wifiStatusName(WiFi.status()));
  tft.drawString(wifiLabel, 10, 42);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.drawString(String("Network: ") + WIFI_SSID, 10, 64);
  tft.drawString(String("Signal: ") + (connected ? String(WiFi.RSSI()) + " dBm" : "unavailable"), 10, 84);
  tft.drawString(String("IP: ") + (connected ? WiFi.localIP().toString() : "none"), 10, 104);
  tft.setTextColor(serverOnline ? TFT_GREEN : TFT_RED, TFT_BLACK);
  tft.drawString(serverOnline ? "Server: online" : "Server: offline", 10, 128);
  tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
  tft.drawString("A: reconnect Wi-Fi", 10, 166);
  tft.drawString("C: back to instruction", 10, 184);
  tft.drawString("B: toggle status / instruction", 10, 202);
}

// One sound for each kind of message. Short, so the next poll is not late.
void beepFor(int level) {
  if (level >= 3) {            // praise: one soft rising pair
    tone(WIO_BUZZER, 880, 90);
    delay(110);
    tone(WIO_BUZZER, 1320, 140);
    delay(150);
  } else if (level == 2) {     // a problem: three short beeps
    for (int i = 0; i < 3; i++) {
      tone(WIO_BUZZER, 1500, 90);
      delay(150);
    }
  } else {                     // a hint: two beeps
    for (int i = 0; i < 2; i++) {
      tone(WIO_BUZZER, 1100, 100);
      delay(170);
    }
  }
  noTone(WIO_BUZZER);
}

// A button press must not wait for a held poll to time out: drop it and send
// the request in a fresh poll that carries the button or the step move.
void sendButtonNow() {
  if (pollInProgress) {
    pollClient.stop();
    pollInProgress = false;
    pollResultReady = false;
  }
  lastPoll = 0;
}

// A/B/C and the 5-way switch left/right depend on the visible screen. A press is
// kept until the next poll takes a help/done request or a step move to the server.
void readButtons() {
  bool a = digitalRead(WIO_KEY_A) == LOW;
  bool b = digitalRead(WIO_KEY_B) == LOW;
  bool c = digitalRead(WIO_KEY_C) == LOW;
  bool left = digitalRead(WIO_5S_LEFT) == LOW;
  bool right = digitalRead(WIO_5S_RIGHT) == LOW;
  if (b && !keyBWasDown) {
    Serial.printf("[button] B: %s\n", wifiPage ? "instruction" : "Wi-Fi status");
    wifiPage = !wifiPage;
    if (wifiPage) drawWifiScreen();
    else drawScreen(shown);
    tone(WIO_BUZZER, 1000, 45);
  }
  if (wifiPage) {
    if (a && !keyAWasDown) {
      Serial.println("[button] A: reconnect Wi-Fi");
      manualReconnectRequested = true;
      tone(WIO_BUZZER, 1200, 60);
    }
    if (c && !keyCWasDown) {
      Serial.println("[button] C: back to instruction");
      wifiPage = false;
      drawScreen(shown);
      tone(WIO_BUZZER, 700, 60);
    }
  } else {
    if (a && !keyAWasDown) {
      Serial.println("[button] A: done, please check");
      pendingButton = "done";
      doneFlash = true;
      doneFlashUntil = millis() + 1000;
      drawDoneFlash();
      tone(WIO_BUZZER, 1200, 60);
      sendButtonNow();
    }
    if (c && !keyCWasDown) {
      Serial.println("[button] C: I need help");
      pendingButton = "help";
      tone(WIO_BUZZER, 700, 60);
      sendButtonNow();
    }
    if (left && !keyLeftWasDown) {
      Serial.println("[button] LEFT: previous step");
      pendingNav = -1;
      tone(WIO_BUZZER, 700, 50);
      sendButtonNow();
    }
    if (right && !keyRightWasDown) {
      Serial.println("[button] RIGHT: next step");
      pendingNav = 1;
      tone(WIO_BUZZER, 1100, 50);
      sendButtonNow();
    }
  }
  keyAWasDown = a;
  keyBWasDown = b;
  keyCWasDown = c;
  keyLeftWasDown = left;
  keyRightWasDown = right;
}

bool changed(const ScreenState& a, const ScreenState& b) {
  return a.assigned != b.assigned || a.online != b.online || a.step != b.step || a.total != b.total ||
         a.trainee != b.trainee || a.action != b.action || a.description != b.description ||
         a.alertId != b.alertId || a.alert != b.alert || a.rehearsal != b.rehearsal ||
         a.done != b.done;
}

void setup() {
  Serial.begin(115200);
  unsigned long t = millis();
  while (!Serial && millis() - t < 3000) {
    // wait for the USB serial port (max 3s)
  }

  Serial.println();
  Serial.println("=== MueKru Wio Display ===");
  Serial.printf("[cfg] SSID: '%s' (len %u), password len %u\n",
                WIFI_SSID, (unsigned)strlen(WIFI_SSID), (unsigned)strlen(WIFI_PASSWORD));
  Serial.printf("[cfg] server: http://%s:%d  device id: %s\n", SERVER_HOST, SERVER_PORT, DEVICE_ID);
  Serial.println("[cfg] Serial Monitor must be 115200 baud");

  pinMode(WIO_BUZZER, OUTPUT);
  pinMode(WIO_KEY_A, INPUT_PULLUP);
  pinMode(WIO_KEY_B, INPUT_PULLUP);
  pinMode(WIO_KEY_C, INPUT_PULLUP);
  pinMode(WIO_5S_LEFT, INPUT_PULLUP);
  pinMode(WIO_5S_RIGHT, INPUT_PULLUP);
  Serial.println("[init] buzzer and buttons ready");

  tft.begin();
  tft.setRotation(3);
  tft.fillScreen(TFT_BLACK);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.setTextSize(2);
  tft.drawString("MueKru", 10, 8);
  tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
  tft.setTextSize(1);
  tft.drawString(String("Wi-Fi: ") + WIFI_SSID, 10, 36);
  tft.drawString(String("Device: ") + DEVICE_ID, 10, 54);
  Serial.println("[init] display ready");

  if (connectWiFi()) {
    Serial.println("[init] ready, waiting for first poll");
  } else {
    lastReconnectAttempt = millis();
  }
}

void loop() {
  readButtons();

  if (doneFlash && (long)(millis() - doneFlashUntil) >= 0) {
    doneFlash = false;
    if (wifiPage) drawWifiScreen();
    else drawScreen(shown);
  }

  if (manualReconnectRequested) {
    manualReconnectRequested = false;
    Serial.println("[wifi] manual reconnect requested from status screen");
    beginWiFiReconnect();
    serverOnline = false;  // confirm the server with an immediate HTTP poll
    lastPoll = 0;
    shown.online = false;
    if (wifiPage) drawWifiScreen();
    else drawScreen(shown);
  }

  if (WiFi.status() == WL_CONNECTED) wifiConnecting = false;

  if (WiFi.status() != WL_CONNECTED) {
    if (pollInProgress) {
      pollClient.stop();
      pollInProgress = false;
      pollResultReady = false;
    }
    if (serverOnline) {
      serverOnline = false;
      shown.online = false;
    }
    if (wifiConnecting && millis() - wifiConnectStarted >= WIFI_CONNECT_TIMEOUT_MS) {
      wifiConnecting = false;
      Serial.printf("[wifi] reconnect timed out (%s)\n", wifiStatusName(WiFi.status()));
    }
    if (!wifiConnecting && millis() - lastReconnectAttempt >= WIFI_RETRY_INTERVAL_MS) {
      beginWiFiReconnect();
    }
    if (wifiPage && millis() - lastWifiPageDraw >= 1000) drawWifiScreen();
    return;
  }

  if (wifiPage && millis() - lastWifiPageDraw >= 1000) drawWifiScreen();

  servicePoll();

  if (pollResultReady) {
    pollResultReady = false;
    ScreenState next = pollResult;
    bool ok = pollResultOk;
    next.online = ok;
    if (ok != serverOnline) {
      serverOnline = ok;
      Serial.printf("[http] server %s\n", ok ? "reachable" : "unreachable");
    }

    if (!ok) {
      next = shown;        // keep the last known step on screen
      next.online = false;
    }

    bool becameDone = ok && next.assigned && next.done && !(hasShown && shown.done);
    if (ok && next.assigned && hasShown && shown.assigned && next.step != shown.step) {
      tone(WIO_BUZZER, 1000, 120);  // a short beep when the trainer moves the step
    }
    if (becameDone) {
      tone(WIO_BUZZER, 1320, 180);  // a short higher beep on the Done page
    }
    bool newAlert = ok && next.assigned && next.alertId != 0 && next.alert.length() > 0 &&
                    next.alertId != lastBeepedAlert;

    if (!hasShown || changed(next, shown)) {
      shown = next;
      hasShown = true;
      if (!wifiPage && !doneFlash) drawScreen(shown);
      if (newAlert) {            // draw first, then sound, so the eye and the ear agree
        lastBeepedAlert = next.alertId;
        Serial.printf("[alert] level %d: %s\n", next.alertLevel, next.alert.c_str());
        beepFor(next.alertLevel);
      }
      if (ok) {
        if (shown.assigned && shown.done) {
          Serial.printf("[step] %s | DONE | %s\n", shown.action.c_str(), shown.trainee.c_str());
        } else if (shown.assigned) {
          Serial.printf("[step] %s | Step %d / %d | %s: %s\n", shown.action.c_str(),
                        shown.step, shown.total, shown.trainee.c_str(), shown.description.c_str());
        } else {
          Serial.println("[step] not assigned to a trainee");
        }
      }
    }
  }

  if (!pollInProgress && !pollResultReady && millis() - lastPoll >= POLL_INTERVAL_MS) {
    lastPoll = millis();
    startPoll();
  }
}
