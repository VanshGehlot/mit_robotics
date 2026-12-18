// Seeed XIAO ESP32S3 Sense | Arduino-ESP32 3.x | OPI PSRAM
// MueKru Wi-Fi camera: joins the venue Wi-Fi, streams MJPEG on port 80, and
// tells the admin-panel server (POST /api/devices/heartbeat, every 2 s) where
// its stream is, so the trainer can drag it onto a trainee at /devices.
//
// Board: "XIAO_ESP32S3". Open Serial Monitor at 115200 baud for diagnostics.
//
// Everything that touches Wi-Fi runs on the Arduino main task. The heartbeat
// is sent from loop() while nobody is watching and between frames while the
// stream is open, so there is no second task sharing WiFiClient/WebServer
// state (that concurrency asserted in xQueueSemaphoreTake on arduino-esp32 3.x).

#include <WiFi.h>
#include <WebServer.h>
#include "esp_camera.h"

// ----- Configuration: WIFI_SSID, WIFI_PASSWORD, SERVER_HOST, SERVER_PORT -----
// Copy secrets.example.h to secrets.h and fill it in. secrets.h stays on your laptop
// and is never put in the repository.
#include "secrets.h"

const char* DEVICE_ID = "cam-1";
const char* DEVICE_NAME = "Camera 1";

const unsigned long HEARTBEAT_INTERVAL_MS = 2000;
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 20000;
const unsigned long WIFI_RETRY_INTERVAL_MS = 10000;
const unsigned long HTTP_TIMEOUT_MS = 1500;

WebServer server(80);
unsigned long lastWifiTry = 0;
unsigned long lastHeartbeat = 0;
bool lastBeatOk = false;
bool firstBeat = true;

void connectWiFi() {
  lastWifiTry = millis();
  Serial.printf("[wifi] connecting to '%s'\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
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

// One short POST /api/devices/heartbeat. Uses a plain WiFiClient with timeouts so
// it can never stall the stream for long.
bool sendHeartbeat() {
  if (WiFi.status() != WL_CONNECTED) return false;
  String path = String("/api/devices/heartbeat");
  String body = String("{\"id\":\"") + DEVICE_ID + "\",\"kind\":\"camera\",\"name\":\"" + DEVICE_NAME
                 + "\",\"stream_url\":\"http://" + WiFi.localIP().toString() + "/stream\""
                 + ",\"rssi\":" + String(WiFi.RSSI())
                 + ",\"uptime\":" + String(millis() / 1000) + "}";
  WiFiClient client;
  if (!client.connect(SERVER_HOST, SERVER_PORT, HTTP_TIMEOUT_MS)) return false;
  client.setTimeout(HTTP_TIMEOUT_MS);
  String req = String("POST ") + path + " HTTP/1.1\r\nHost: " + SERVER_HOST + ":" + String(SERVER_PORT)
               + "\r\nContent-Type: application/json\r\nContent-Length: " + String(body.length())
               + "\r\nConnection: close\r\n\r\n" + body;
  size_t sent = client.write((const uint8_t*)req.c_str(), req.length());
  if (sent != req.length()) {
    client.stop();
    return false;
  }
  unsigned long t0 = millis();
  while (client.connected() && !client.available() && millis() - t0 < HTTP_TIMEOUT_MS) {
    delay(2);
  }
  if (!client.available()) {
    client.stop();
    return false;
  }
  String status = client.readStringUntil('\n');
  client.stop();
  return status.indexOf(" 200 ") > 0;
}

void heartbeatTick() {
  if (millis() - lastHeartbeat < HEARTBEAT_INTERVAL_MS) return;
  lastHeartbeat = millis();
  bool ok = sendHeartbeat();
  if (firstBeat || ok != lastBeatOk) {
    Serial.printf("[heartbeat] %s\n", ok ? "server answered" : "server unreachable");
    lastBeatOk = ok;
    firstBeat = false;
  }
}

void streamCamera() {
  auto client = server.client();
  client.print("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=muekruframe\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n");
  while (client.connected()) {
    camera_fb_t* frame = esp_camera_fb_get();
    if (!frame) break;
    client.printf("--muekruframe\r\nContent-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n", (unsigned)frame->len);
    bool ok = client.write(frame->buf, frame->len) == frame->len;
    esp_camera_fb_return(frame);
    if (!ok) break;
    client.print("\r\n");
    heartbeatTick();  // keep the device online while a viewer is connected
    delay(5);
  }
  client.stop();
}

void setup() {
  Serial.begin(115200);
  delay(1500);
  Serial.println();
  Serial.println("=== MueKru camera ===");
  Serial.printf("[cfg] device '%s' (%s) -> http://%s:%d\n", DEVICE_ID, DEVICE_NAME, SERVER_HOST, SERVER_PORT);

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

  // Join the Wi-Fi before opening the stream server, so the network stack is up.
  connectWiFi();

  server.on("/", HTTP_GET, []() {
    server.send(200, "text/html", "<meta name=viewport content='width=device-width,initial-scale=1'><title>MueKru</title><body style='background:#112634;color:white;text-align:center;font:16px sans-serif'><h2>MueKru &middot; Live</h2><img style='width:96%;max-width:900px' src='/stream'>");
  });
  server.on("/stream", HTTP_GET, streamCamera);
  server.begin();
  Serial.println("[cam] stream server on port 80");

  heartbeatTick();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED && millis() - lastWifiTry > WIFI_RETRY_INTERVAL_MS) {
    connectWiFi();
  }
  heartbeatTick();
  server.handleClient();
  delay(2);
}
