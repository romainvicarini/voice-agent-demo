// Point d'entrée : serveur HTTP (webhook Twilio) + WebSocket (flux audio de l'appel)
"use strict";

const http = require("http");
const express = require("express");
const { WebSocketServer } = require("ws");
const config = require("./config");
const webhookRouter = require("./routes/webhook");
const { handleAgentStream } = require("./agent/index");

config.assertEnv("server");

const log = {
  info: (msg, data) => console.log(`[INFO] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

const app = express();

// Twilio envoie les webhooks en application/x-www-form-urlencoded
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Healthcheck : utilisé par l'hébergeur pour vérifier que le service répond
app.get("/health", (req, res) => {
  res.json({ status: "ok", restaurant: config.restaurant.name });
});

// Webhook Twilio (appel entrant)
app.use("/webhook", webhookRouter);

// http.createServer permet d'attacher le serveur WebSocket au même port
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

// Upgrade HTTP → WebSocket uniquement sur /agent/stream
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === "/agent/stream") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  } else {
    socket.destroy();
  }
});

wss.on("connection", (ws, req) => {
  log.info("Connexion WebSocket Twilio Media Streams reçue");
  handleAgentStream(ws, req);
});

server.listen(config.port, () => {
  log.info(`Agent vocal de ${config.restaurant.name} en ligne sur le port ${config.port}`);
});
