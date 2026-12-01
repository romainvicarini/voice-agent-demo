// Point d'entrée du mode agent IA vocal
// Appelé par src/index.js lors d'une connexion WebSocket à /agent/stream
"use strict";

const { runPipeline } = require("./pipeline");

const log = {
  info: (msg, data) => console.log(`[AGENT] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[AGENT] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

/**
 * Gère une connexion WebSocket Twilio Media Streams entrante.
 * Instancie et exécute le pipeline STT → LLM → TTS.
 *
 * @param {WebSocket} ws  - Instance WebSocket de la connexion Twilio
 * @param {object}    req - Requête HTTP d'upgrade initiale
 */
async function handleAgentStream(ws, req) {
  log.info(`Nouvelle connexion agent depuis ${req.socket?.remoteAddress ?? "inconnu"}`);

  try {
    await runPipeline(ws);
  } catch (err) {
    log.error("Erreur fatale dans le pipeline agent", err.message);

    // Fermer proprement le WebSocket en cas d'erreur non rattrapée
    try {
      if (ws.readyState === 1) {
        ws.close();
      }
    } catch {
      // Ignore si le WebSocket est déjà fermé
    }
  }
}

module.exports = { handleAgentStream };
