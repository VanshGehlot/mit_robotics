// Wio Terminal trainee display for MueKru.
// Board: "Seeed Wio Terminal" (install the "Seeed SAMD Boards" package in Arduino IDE)
//
// Two ways to reach the admin panel, chosen by USE_SERIAL below:
//
//   USE_SERIAL = true   the USB cable. Every ~700 ms the sketch writes
//                       POLL id=wio-1 uptime=..\n  and reads back
//                       STATE {"assigned":true,"trainee":..,"action":..,"step":n,"total":m}\n
//                       Start the server with --serial (auto-finds /dev/cu.usbmodem*).
//                       No Wi-Fi is used, so WIFI_SSID / SERVER_HOST can stay wrong.
//   USE_SERIAL = false  the venue Wi-Fi (2.4 GHz only, WPA2). GET
//                       http://<SERVER_HOST>:8790/api/device/wio/poll?id=wio-1&rssi=..&uptime=..
//
// The answer carries the step of the trainee this Wio is assigned to (assigned
// from the trainer's /devices page), and the screen shows the action title,
// Step n / total, the trainee and the step description.
//
// Open Serial Monitor at 115200 baud for verbose diagnostics.

#include <rpcWiFi.h>
#include "TFT_eSPI.h"

// ----- Configuration -----
const bool USE_SERIAL = true;  // true: USB serial (server --serial); false: Wi-Fi

const char* WIFI_SSID = "S25terical";
const char* WIFI_PASSWORD = "N2a0t0t4";
const char* SERVER_HOST = "10.223.16.234";  // LAN IP of the laptop running admin-panel

const int SERVER_PORT = 8790;
const char* DEVICE_ID = "wio-1";

const unsigned long POLL_INTERVAL_MS = 700;
const unsigned long HTTP_TIMEOUT_MS = 3000;
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 20000;
const unsigned long WIFI_RETRY_INTERVAL_MS = 10000;

TFT_eSPI tft = TFT_eSPI();

unsigned long lastPoll = 0;
unsigned long lastReconnectAttempt = 0;
bool serverOnline = false;
String lastHttpError = "";
unsigned long lastDebugPrint = 0;
const unsigned long DEBUG_INTERVAL_MS = 5000;  // how often to log a failed poll

struct ScreenState {
  bool assigned = false;
  bool online = false;
  String trainee;
  String action;
  String description;
  int step = 0;
  int total = 0;
};

ScreenState shown;
bool hasShown = false;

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
  Serial.printf("[cfg] link: %s\n", USE_SERIAL ? "USB serial" : "Wi-Fi");
  Serial.println("[cfg] Serial Monitor must be 115200 baud");

  pinMode(WIO_BUZZER, OUTPUT);
  Serial.println("[init] buzzer pin ready");

  tft.begin();
  tft.setRotation(3);
  tft.fillScreen(TFT_BLACK);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.setTextSize(2);
  tft.drawString("MueKru", 10, 8);
  tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
  tft.setTextSize(1);
  tft.drawString(USE_SERIAL ? String("Link: USB serial") : String("Wi-Fi: ") + WIFI_SSID, 10, 36);
  tft.drawString(String("Device: ") + DEVICE_ID, 10, 54);
  Serial.println("[init] display ready");

  if (USE_SERIAL) {
    tft.setTextSize(2);
    tft.setTextColor(TFT_WHITE, TFT_BLACK);
    tft.drawString("Waiting for trainer...", 10, 100);
    Serial.println("[init] serial mode: polling over USB serial (start the server with --serial)");
  } else if (connectWiFi()) {
    Serial.println("[init] ready, waiting for first poll");
  } else {
    lastReconnectAttempt = millis();
  }
}

void loop() {
  if (USE_SERIAL) {
    if (millis() - lastPoll >= POLL_INTERVAL_MS) {
      lastPoll = millis();
      ScreenState next;
      bool ok = pollSerial(next);
      handlePollResult(ok, next);
    }
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - lastReconnectAttempt > WIFI_RETRY_INTERVAL_MS) {
      lastReconnectAttempt = millis();
      Serial.println("[wifi] not connected - retrying");
      connectWiFi();
    }
    return;
  }

  if (millis() - lastPoll >= POLL_INTERVAL_MS) {
    lastPoll = millis();
    ScreenState next;
    bool ok = pollServer(next);
    handlePollResult(ok, next);
  }
}

// Takes one poll answer (from Wi-Fi or USB serial) and updates the screen.
void handlePollResult(bool ok, ScreenState next) {
  next.online = ok;
  if (ok != serverOnline) {
    serverOnline = ok;
    Serial.printf("[%s] server %s\n", USE_SERIAL ? "serial" : "http", ok ? "reachable" : "unreachable");
  }
  if (!ok && millis() - lastDebugPrint >= DEBUG_INTERVAL_MS) {
    lastDebugPrint = millis();
    if (USE_SERIAL) {
      Serial.printf("[serial] poll failed: %s\n", lastHttpError.c_str());
    } else {
      Serial.printf("[http] poll http://%s:%d failed: %s | RSSI %d dBm, IP %s, gw %s\n",
                    SERVER_HOST, SERVER_PORT, lastHttpError.c_str(), (int)WiFi.RSSI(),
                    WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str());
    }
  }

  if (!ok) {
    next = shown;        // keep the last known step on screen
    next.online = false;
  }

  if (ok && next.assigned && hasShown && shown.assigned && next.step != shown.step) {
    tone(WIO_BUZZER, 1000, 120);  // a short beep when the trainer moves the step
  }

  if (!hasShown || changed(next, shown)) {
    shown = next;
    hasShown = true;
    drawScreen(shown);
    if (ok) {
      if (shown.assigned) {
        Serial.printf("[step] %s | Step %d / %d | %s: %s\n", shown.action.c_str(),
                      shown.step, shown.total, shown.trainee.c_str(), shown.description.c_str());
      } else {
        Serial.println("[step] not assigned to a trainee");
      }
    }
  }
}

bool changed(const ScreenState& a, const ScreenState& b) {
  return a.assigned != b.assigned || a.online != b.online || a.step != b.step || a.total != b.total ||
         a.trainee != b.trainee || a.action != b.action || a.description != b.description;
}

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
    Serial.printf("[wifi] IP: %s  gateway: %s  subnet: %s\n",
                  WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str(),
                  WiFi.subnetMask().toString().c_str());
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

// Polls the server. Returns false when the server cannot be reached; otherwise
// fills `out` with what the screen should show.
bool pollServer(ScreenState& out) {
  WiFiClient client;
  unsigned long t0 = millis();
  if (!client.connect(SERVER_HOST, SERVER_PORT)) {
    client.stop();
    lastHttpError = String("connect failed after ") + String(millis() - t0) + " ms";
    return false;
  }

  String path = String("/api/device/wio/poll?id=") + DEVICE_ID + "&rssi=" + String(WiFi.RSSI()) +
                "&uptime=" + String(millis() / 1000);
  client.print(String("GET ") + path + " HTTP/1.1\r\n");
  client.print(String("Host: ") + SERVER_HOST + "\r\n");
  client.print("Connection: close\r\n\r\n");

  String response;
  unsigned long lastData = millis();
  while (true) {
    while (client.available()) {
      response += (char)client.read();
      lastData = millis();
    }
    if (!client.connected()) break;
    if (millis() - lastData > HTTP_TIMEOUT_MS) break;
  }
  client.stop();

  int bodyStart = response.indexOf("\r\n\r\n");
  if (bodyStart < 0) {
    int nl = response.indexOf("\r\n");
    String first = nl > 0 ? response.substring(0, nl) : response.substring(0, 80);
    lastHttpError = String("no HTTP header in ") + String(response.length()) + " bytes: " + first;
    return false;
  }
  lastHttpError = "";
  String body = response.substring(bodyStart + 4);

  jsonBool(body, "assigned", out.assigned);
  jsonString(body, "trainee", out.trainee);
  jsonString(body, "action", out.action);
  jsonString(body, "description", out.description);
  jsonInt(body, "step", out.step);
  jsonInt(body, "total", out.total);
  return true;
}

// Polls the server over the USB cable (USE_SERIAL = true; server --serial).
// Writes "POLL id=wio-1 uptime=..\n" and waits for "STATE {json}\n" or "ERR ..\n".
bool pollSerial(ScreenState& out) {
  while (Serial.available()) Serial.read();  // drop stale input

  Serial.print("POLL id=");
  Serial.print(DEVICE_ID);
  Serial.print(" uptime=");
  Serial.println(millis() / 1000);

  String line = "";
  unsigned long t0 = millis();
  while (millis() - t0 < HTTP_TIMEOUT_MS) {
    while (Serial.available()) {
      char c = (char)Serial.read();
      if (c == '\n') {
        line.trim();
        if (line.startsWith("STATE ")) {
          lastHttpError = "";
          String body = line.substring(6);
          jsonBool(body, "assigned", out.assigned);
          jsonString(body, "trainee", out.trainee);
          jsonString(body, "action", out.action);
          jsonString(body, "description", out.description);
          jsonInt(body, "step", out.step);
          jsonInt(body, "total", out.total);
          return true;
        }
        if (line.startsWith("ERR ")) {
          lastHttpError = line.substring(4);
          return false;
        }
        line = "";
      } else if (c != '\r' && line.length() < 2048) {
        line += c;
      }
    }
    delay(1);
  }
  lastHttpError = String("no answer within ") + String(HTTP_TIMEOUT_MS) + " ms";
  return false;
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
    tft.setTextDatum(TL_DATUM);
    return;
  }

  tft.setTextDatum(TL_DATUM);

  // Action title
  tft.setTextSize(2);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  tft.drawString(fitText(s.action, 304), 8, 6);

  // Step number, large
  tft.setTextSize(3);
  tft.setTextColor(TFT_CYAN, TFT_BLACK);
  String stepLine = String("Step ") + s.step + " / " + s.total;
  tft.drawString(stepLine, 8, 32);

  // Trainee
  tft.setTextSize(1);
  tft.setTextColor(TFT_LIGHTGREY, TFT_BLACK);
  tft.drawString(String("Trainee: ") + s.trainee, 8, 66);

  tft.drawFastHLine(8, 82, 304, TFT_DARKGREY);

  // Step description
  tft.setTextSize(2);
  tft.setTextColor(TFT_WHITE, TFT_BLACK);
  drawWrapped(s.description, 8, 92, 304, 24, 5);

  // Footer
  tft.setTextSize(1);
  tft.setTextColor(s.online ? TFT_GREEN : TFT_RED, TFT_BLACK);
  tft.drawString(s.online ? "online" : "server offline", 8, 226);
  tft.setTextColor(TFT_DARKGREY, TFT_BLACK);
  tft.drawString(String("ID: ") + DEVICE_ID, 230, 226);
}
