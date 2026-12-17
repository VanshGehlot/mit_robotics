// A stand-in for voice.invalid for the live coach tests. Nothing leaves this laptop.
//   const fake = await startFakeVoiceService();
//   start the MueKru server with MUEKRU_COACH_BASE=fake.url and a made-up VOICE_API_KEY
//   fake.calls   every request: {path, method, auth, type, body}
//   fake.state.secretStatus / connectStatus   set to an error code to test failures
//   await fake.close()
import { createServer } from "node:http";

export async function startFakeVoiceService() {
  const calls = [];
  const state = { secretStatus: 200, connectStatus: 200 };
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      calls.push({ path: req.url, method: req.method, auth: req.headers.authorization || "",
        type: req.headers["content-type"] || "", body });
      if (req.method === "POST" && req.url === "/v1/realtime/client_secrets") {
        if (state.secretStatus !== 200) {
          res.writeHead(state.secretStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Incorrect API key provided: sk-fake-****9999." } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: "ek_fake_client_secret", expires_at: Math.floor(Date.now() / 1000) + 120,
          session: {} }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/realtime/calls") {
        res.writeHead(state.connectStatus, { ...cors, "Content-Type": "application/sdp" });
        res.end(state.connectStatus === 200 ? "v=0\r\no=fake-answer\r\n" : "");
        return;
      }
      res.writeHead(404, cors);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    state,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
