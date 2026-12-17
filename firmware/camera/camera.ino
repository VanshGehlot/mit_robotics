// Seeed XIAO ESP32S3 Sense | Arduino-ESP32 3.x | OPI PSRAM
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

WebServer server(80);
unsigned long lastWifiTry = 0;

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
      if (first || ok != lastOk) {
        Serial.printf("[heartbeat] %s\n", ok ? "server answered" : "server unreachable");
        lastOk = ok;
        first = false;
      }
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
    server.send(200, "text/html", "<meta name=viewport content='width=device-width,initial-scale=1'><title>MueKru</title><body style='background:#112634;color:white;text-align:center;font:16px sans-serif'><h2>MueKru &middot; Live</h2><img style='width:96%;max-width:900px' src='/stream'>");
  });
  server.on("/stream", HTTP_GET, streamCamera);
  server.begin();
  Serial.println("[cam] stream server on port 80");

  connectWiFi();

  // Core 1 keeps the camera capture pipeline warm; the task sleeps 2 s at a time
  // so the stream still gets the core.
  xTaskCreatePinnedToCore(heartbeatTask, "heartbeat", 8192, NULL, 1, NULL, 1);
}

void loop() {
  server.handleClient();
  delay(2);
}
