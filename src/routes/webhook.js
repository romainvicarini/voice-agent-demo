// Route webhook Twilio : chaque appel entrant ouvre un flux audio vers l'agent
// Validation de signature Twilio (protection contre les requêtes falsifiées)
"use strict";

const express = require("express");
const twilio = require("twilio");
const config = require("../config");

const router = express.Router();

const log = {
  info: (msg, data) => console.log(`[INFO] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  warn: (msg, data) => console.warn(`[WARN] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[ERROR] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

// ─── Middleware de validation de signature Twilio ────────────────────────────

/**
 * Valide la signature X-Twilio-Signature présente dans les headers.
 * Rejet avec HTTP 403 si la signature est invalide ou absente.
 */
function validateTwilioSignature(req, res, next) {
  // Mode développement : désactiver la validation pour ngrok/tests locaux
  if (process.env.SKIP_TWILIO_VALIDATION === "true") {
    log.warn("Validation signature Twilio désactivée (SKIP_TWILIO_VALIDATION=true)");
    return next();
  }

  const twilioSignature = req.headers["x-twilio-signature"];

  // Reconstitution de l'URL publique complète (nécessaire pour la validation)
  // Un proxy (Railway, ngrok) peut ajouter x-forwarded-* : on les utilise si présents
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const fullUrl = `${proto}://${host}${req.originalUrl}`;

  const isValid = twilio.validateRequest(
    config.twilioAuthToken,
    twilioSignature,
    fullUrl,
    req.body // les paramètres POST sont inclus dans la signature
  );

  if (!isValid) {
    log.warn("Signature Twilio invalide — requête rejetée", { url: fullUrl });
    return res.status(403).send("Forbidden: signature Twilio invalide");
  }

  next();
}

// ─── POST /webhook/incoming-call ─────────────────────────────────────────────

/**
 * Point d'entrée pour chaque appel entrant.
 * Retourne un TwiML <Connect><Stream> qui ouvre le WebSocket /agent/stream.
 */
router.post("/incoming-call", validateTwilioSignature, (req, res) => {
  log.info("Appel entrant reçu", { callSid: req.body.CallSid });

  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  const host = req.headers["x-forwarded-host"] || req.headers.host;

  // Twilio Media Streams exige une connexion WSS (TLS) en production
  const wsProto = proto === "https" ? "wss" : "ws";
  const streamUrl = `${wsProto}://${host}/agent/stream`;

  const response = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${streamUrl}">
      <Parameter name="restaurantId" value="${config.restaurantId}"/>
      <Parameter name="callerNumber" value="${req.body.From || ""}"/>
    </Stream>
  </Connect>
</Response>`;

  log.info(`TwiML Media Stream vers ${streamUrl}`);
  res.type("text/xml").send(response);
});

module.exports = router;
