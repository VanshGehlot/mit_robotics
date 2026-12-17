// Copy this file to secrets.h (same folder) and fill in the three values.
// secrets.h is in .gitignore: the Wi-Fi password must never go into the repository.

const char* WIFI_SSID = "YOUR_WIFI_NAME";          // 2.4 GHz, WPA2 (the Wio cannot do WPA3 or 5 GHz)
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* SERVER_HOST = "192.168.1.100";         // this laptop's address on that Wi-Fi; the station prints it
const int SERVER_PORT = 8790;                      // the port the station runs on
