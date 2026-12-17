// Seeed XIAO ESP32S3 Sense | Arduino-ESP32 3.x and 4.x | OPI PSRAM
// MueKru Wi-Fi camera: joins the venue Wi-Fi, streams MJPEG on port 80, and
// tells the admin-panel server (POST /api/devices/heartbeat, every 2 s) where
// its stream is, so the trainer can drag it onto a trainee at /devices.
//
// Board: "XIAO_ESP32S3". Open Serial Monitor at 115200 baud for diagnostics.

#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include "esp_camera.h"

// ----- Configuration: edit these three lines for the venue -----
const char* WIFI_SSID = "S25terical";
const char* WIFI_PASSWORD = "N2a0t0t4";
const char* SERVER_HOST = "10.223.16.234";  // LAN IP of the laptop running admin-panel

const int SERVER_PORT = 8790;
const char* DEVICE_ID = "cam-1";
const char* DEVICE_NAME = "Camera 1";

const unsigned long HEARTBEAT_INTERVAL_MS = 2000;
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 20000;
const unsigned long WIFI_RETRY_INTERVAL_MS = 10000;
const unsigned long SERVER_STALE_MS = 6000;  // no answered heartbeat for this long = unreachable
const unsigned long STATUS_PRINT_INTERVAL_MS = 5000;

// Onboard LED of the XIAO ESP32S3 (GPIO21, lights on LOW):
//   fast blink = joining Wi-Fi, slow blink = Wi-Fi up but server unreachable, solid = all good
const int STATUS_LED_PIN = 21;

WebServer server(80);
unsigned long lastWifiTry = 0;
volatile bool serverReachable = false;
volatile unsigned long lastHeartbeatOk = 0;
unsigned long lastStatusPrint = 0;

// One line for the web page and the serial log: Wi-Fi and server state.
String statusHtml() {
  String s;
  if (WiFi.status() == WL_CONNECTED) {
    s = String("Wi-Fi connected ") + WiFi.localIP().toString() + " (" + String((int)WiFi.RSSI()) + " dBm)";
  } else {
    s = "Wi-Fi connecting...";
  }
  bool up = serverReachable && (millis() - lastHeartbeatOk < SERVER_STALE_MS);
  s += up ? " &middot; Server reachable" : " &middot; Server unreachable";
  return s;
}

void updateLed() {
  unsigned long now = millis();
  bool wifi = WiFi.status() == WL_CONNECTED;
  bool up = serverReachable && (now - lastHeartbeatOk < SERVER_STALE_MS);
  bool on;
  if (!wifi) {
    on = (now / 150) % 2 == 0;        // fast blink
  } else if (!up) {
    on = (now / 600) % 2 == 0;        // slow blink
  } else {
    on = true;                        // solid
  }
  digitalWrite(STATUS_LED_PIN, on ? LOW : HIGH);
}

void connectWiFi() {
  lastWifiTry = millis();
  Serial.printf("[wifi] connecting to '%s'\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < WIFI_CONNECT_TIMEOUT_MS) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[wifi] CONNECTED in %lu ms\n", millis() - t0);
    Serial.printf("[wifi] IP: %s  RSSI: %d dBm\n",
                  WiFi.localIP().toString().c_str(), (int)WiFi.RSSI());
  } else {
    Serial.printf("[wifi] FAILED after %lu ms, status = %d\n", millis() - t0, (int)WiFi.status());
  }
}

void streamCamera() {
  auto client = server.client();
  client.print("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=muekruframe\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n");
  while (client.connected()) {
    updateLed();  // loop() is blocked while streaming (or idle), so keep the LED alive here
    camera_fb_t* frame = esp_camera_fb_get();
    if (!frame) break;
    client.printf("--muekruframe\r\nContent-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n", (unsigned)frame->len);
    bool ok = client.write(frame->buf, frame->len) == frame->len;
    esp_camera_fb_return(frame);
    if (!ok) break;
    client.print("\r\n");
    delay(5);
  }
  client.stop();
}

bool sendHeartbeat() {
  String url = String("http://") + SERVER_HOST + ":" + String(SERVER_PORT) + "/api/devices/heartbeat";
  String payload = String("{\"id\":\"") + DEVICE_ID + "\",\"kind\":\"camera\",\"name\":\"" + DEVICE_NAME
                 + "\",\"stream_url\":\"http://" + WiFi.localIP().toString() + "/stream\""
                 + ",\"rssi\":" + String(WiFi.RSSI())
                 + ",\"uptime\":" + String(millis() / 1000) + "}";
  WiFiClient client;
  HTTPClient http;
  http.setTimeout(2500);
  http.setConnectTimeout(2500);
  if (!http.begin(client, url)) return false;
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(payload);
  http.end();
  return code == 200;
}

// Runs on its own FreeRTOS task so a long MJPEG stream in loop() never
// delays the heartbeat.
void heartbeatTask(void *arg) {
  bool lastOk = false;
  bool first = true;
  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      if (millis() - lastWifiTry > WIFI_RETRY_INTERVAL_MS) connectWiFi();
    } else {
      bool ok = sendHeartbeat();
      serverReachable = ok;
      if (ok) lastHeartbeatOk = millis();
      if (first || ok != lastOk) {
        Serial.printf("[heartbeat] %s\n", ok ? "server answered" : "server unreachable");
        lastOk = ok;
        first = false;
      }
    }
    if (millis() - lastStatusPrint >= STATUS_PRINT_INTERVAL_MS) {
      lastStatusPrint = millis();
      Serial.printf("[status] wifi=%s ip=%s rssi=%d server=%s\n",
                    WiFi.status() == WL_CONNECTED ? "up" : "down",
                    WiFi.localIP().toString().c_str(), (int)WiFi.RSSI(),
                    (serverReachable && millis() - lastHeartbeatOk < SERVER_STALE_MS) ? "up" : "down");
    }
    vTaskDelay(pdMS_TO_TICKS(HEARTBEAT_INTERVAL_MS));
  }
}

void setup() {
  Serial.begin(115200);
  delay(1500);
  Serial.println();
  Serial.println("=== MueKru camera ===");
  Serial.printf("[cfg] device '%s' (%s) -> http://%s:%d\n", DEVICE_ID, DEVICE_NAME, SERVER_HOST, SERVER_PORT);

  pinMode(STATUS_LED_PIN, OUTPUT);
  digitalWrite(STATUS_LED_PIN, HIGH);  // LED off

  camera_config_t c = {};
  c.pin_pwdn = -1; c.pin_reset = -1; c.pin_xclk = 10;
  c.pin_sccb_sda = 40; c.pin_sccb_scl = 39;
  c.pin_d0 = 15; c.pin_d1 = 17; c.pin_d2 = 18; c.pin_d3 = 16;
  c.pin_d4 = 14; c.pin_d5 = 12; c.pin_d6 = 11; c.pin_d7 = 48;
  c.pin_vsync = 38; c.pin_href = 47; c.pin_pclk = 13;
  c.ledc_channel = LEDC_CHANNEL_0; c.ledc_timer = LEDC_TIMER_0;
  c.xclk_freq_hz = 20000000; c.pixel_format = PIXFORMAT_JPEG;
  bool ram = psramFound();
  c.frame_size = ram ? FRAMESIZE_VGA : FRAMESIZE_QVGA;
  c.jpeg_quality = 14; c.fb_count = ram ? 2 : 1;
  c.fb_location = ram ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;
  c.grab_mode = ram ? CAMERA_GRAB_LATEST : CAMERA_GRAB_WHEN_EMPTY;
  esp_err_t err = esp_camera_init(&c);
  if (err != ESP_OK) {
    Serial.printf("Camera error 0x%x\n", err);
    return;
  }

  // Reverse the sensor default once per boot for both the UI and MJPEG.
  sensor_t *sensor = esp_camera_sensor_get();
  if (sensor && sensor->set_hmirror) {
    int target = sensor->status.hmirror ? 0 : 1;
    if (sensor->set_hmirror(sensor, target) != 0) {
      Serial.println("Horizontal flip failed");
    } else {
      Serial.printf("MueKru hmirror=%d\n", target);
    }
  } else {
    Serial.println("Horizontal flip unavailable");
  }

  server.on("/", HTTP_GET, []() {
    String html = "<meta name=viewport content='width=device-width,initial-scale=1'><title>MueKru</title>"
                  "<body style='background:#112634;color:white;text-align:center;font:16px sans-serif'>"
                  "<h2>MueKru &middot; Live</h2>"
                  "<p style='font-size:14px;color:#cfe3ee'>" + statusHtml() + "</p>"
                  "<img style='width:96%;max-width:900px' src='/stream'>";
    server.send(200, "text/html", html);
  });
  server.on("/stream", HTTP_GET, streamCamera);

  // Wi-Fi first: it starts the lwIP TCP/IP stack. server.begin() opens a socket,
  // and on Arduino-ESP32 4.x a socket before WiFi.mode()/begin() asserts
  // (xQueueSemaphoreTake, pxQueue == NULL in tcpip_send_msg_wait_sem).
  connectWiFi();
  server.begin();
  Serial.println("[cam] stream server on port 80");

  // Core 1 keeps the camera capture pipeline warm; the task sleeps 2 s at a time
  // so the stream still gets the core.
  xTaskCreatePinnedToCore(heartbeatTask, "heartbeat", 8192, NULL, 1, NULL, 1);
}

void loop() {
  updateLed();
  server.handleClient();
  delay(2);
}
