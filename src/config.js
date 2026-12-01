// Configuration centralisée — lit les variables d'environnement
// La présence des clés est vérifiée par chaque point d'entrée (serveur ou simulateur)
"use strict";

require("dotenv").config();

const { loadRestaurantConfig } = require("./agent/restaurant-config");

// Clés nécessaires au serveur téléphonique (Twilio Media Streams + STT + TTS + LLM)
const SERVER_VARS = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "DEEPGRAM_API_KEY", "ANTHROPIC_API_KEY"];

// Le simulateur texte n'a besoin que du LLM
const SIMULATOR_VARS = ["ANTHROPIC_API_KEY"];

const TTS_PROVIDER = process.env.TTS_PROVIDER || "cartesia";
const TTS_VARS = TTS_PROVIDER === "elevenlabs" ? ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"] : ["CARTESIA_API_KEY"];

/**
 * Arrête le processus si une variable obligatoire manque.
 * @param {"server"|"simulator"} target
 */
function assertEnv(target) {
  const required = target === "server" ? [...SERVER_VARS, ...TTS_VARS] : SIMULATOR_VARS;
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    console.error(
      `[ERROR] Variables d'environnement manquantes : ${missing.join(", ")}\n` +
        `Copiez .env.example vers .env et renseignez-les.`
    );
    process.exit(1);
  }
}

// ID du restaurant — pointe vers restaurants/{RESTAURANT_ID}.json
const restaurantId = process.env.RESTAURANT_ID || "demo_bistro";

// Chargement de la config restaurant depuis le JSON (échoue si fichier absent)
let restaurant;
try {
  restaurant = loadRestaurantConfig(restaurantId);
} catch (err) {
  console.error(`[ERROR] ${err.message}`);
  process.exit(1);
}

const config = {
  assertEnv,

  // Twilio
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID,
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN,

  // Application
  restaurantId,
  restaurant,
  port: parseInt(process.env.PORT || "3000", 10),

  // Agent vocal
  deepgramApiKey: process.env.DEEPGRAM_API_KEY,
  cartesiaApiKey: process.env.CARTESIA_API_KEY,
  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  llmModel: process.env.LLM_MODEL || "claude-sonnet-4-6",
  ttsProvider: TTS_PROVIDER,
  transferPhoneNumber: process.env.TRANSFER_PHONE_NUMBER,
  smsEnabled: process.env.SMS_ENABLED === "true",
};

module.exports = config;
