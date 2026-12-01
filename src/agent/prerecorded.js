// Phrases pré-enregistrées — court-circuit du TTS pour les intentions fréquentes
// Fichiers .mulaw 8kHz dans assets/audio/ (mulaw G.711, compatible Twilio Media Streams)
// Si le fichier est absent, le pipeline bascule automatiquement sur le TTS Cartesia.
"use strict";

const fs = require("fs");
const path = require("path");

const AUDIO_DIR = path.join(__dirname, "../../assets/audio");

const PRERECORDED = {
  welcome: {
    file: "welcome.mulaw",
    triggers: [],
  },
  goodbye: {
    file: "goodbye.mulaw",
    triggers: ["au revoir", "bonne soirée", "à bientôt", "bonne journée"],
  },
  hours: {
    file: "hours.mulaw",
    triggers: ["horaires", "fermé", "ouvert jusqu"],
  },
  reservation_sent: {
    file: "reservation_sent.mulaw",
    triggers: ["lien de réservation", "je vous envoie"],
  },
};

/**
 * Cherche une intention dont les triggers correspondent au texte donné.
 * Retourne le chemin absolu du fichier .mulaw si le fichier existe, sinon null.
 *
 * @param {string} text - Texte généré par le LLM
 * @returns {string|null} Chemin absolu du fichier audio, ou null
 */
function matchPrerecorded(text) {
  const lower = text.toLowerCase();
  for (const entry of Object.values(PRERECORDED)) {
    if (entry.triggers.length === 0) continue;
    if (entry.triggers.some((t) => lower.includes(t))) {
      const filePath = path.join(AUDIO_DIR, entry.file);
      if (fs.existsSync(filePath)) return filePath;
    }
  }
  return null;
}

/**
 * Retourne le chemin absolu du fichier audio pour une intention nommée.
 * Retourne null si l'intention est inconnue ou si le fichier est absent.
 *
 * @param {string} name - Clé d'intention (ex: 'welcome', 'goodbye')
 * @returns {string|null}
 */
function getPrerecorded(name) {
  const entry = PRERECORDED[name];
  if (!entry) return null;
  const filePath = path.join(AUDIO_DIR, entry.file);
  return fs.existsSync(filePath) ? filePath : null;
}

module.exports = { matchPrerecorded, getPrerecorded };
