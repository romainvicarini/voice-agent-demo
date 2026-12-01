// Synthèse vocale — routage vers Cartesia ou ElevenLabs selon TTS_PROVIDER
// Format de sortie : mulaw 8kHz raw (compatible Twilio Media Streams)
// Utilise fetch natif avec ReadableStream — aucune dépendance HTTP externe
"use strict";

const config = require("../config");

const log = {
  info: (msg, data) => console.log(`[TTS] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  warn: (msg, data) => console.warn(`[TTS] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[TTS] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

// Provider actif : 'cartesia' (défaut) ou 'elevenlabs'
const TTS_PROVIDER = process.env.TTS_PROVIDER || "cartesia";

// ─── Conversion PCM s16le → mulaw (G.711) ──────────────────────────────────
// Cartesia ne supporte pas mulaw en sortie raw — on demande pcm_s16le
// et on convertit avant d'envoyer à Twilio.

function _encodeMulawSample(sample) {
  const BIAS = 0x84;
  let sign = 0;
  if (sample < 0) {
    sign = 0x80;
    sample = -sample;
  }
  sample += BIAS;
  if (sample > 32767) sample = 32767;
  let exponent = 7;
  let expMask = 0x4000;
  while ((sample & expMask) === 0 && exponent > 0) {
    exponent--;
    expMask >>= 1;
  }
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

function _pcm16leToMulaw(pcmBuffer) {
  const numSamples = Math.floor(pcmBuffer.length / 2);
  const out = Buffer.allocUnsafe(numSamples);
  for (let i = 0; i < numSamples; i++) {
    out[i] = _encodeMulawSample(pcmBuffer.readInt16LE(i * 2));
  }
  return out;
}

// ─── Provider Cartesia ──────────────────────────────────────────────────────
// POST https://api.cartesia.ai/tts/bytes
// Latence ~150ms · Prix ~0,005$/min · Recommandé pour la production

const CARTESIA_ENDPOINT = "https://api.cartesia.ai/tts/bytes";
// Identifiant de voix Cartesia — voix française féminine chaleureuse
// https://play.cartesia.ai/voices (filtrer par langue "French")
const CARTESIA_VOICE_ID = process.env.CARTESIA_VOICE_ID || "7c58f4a4-a72c-42fa-a503-41b9408820f3";

async function _streamCartesia(text, onChunk, controller, abortedRef) {
  let response;
  try {
    response = await fetch(CARTESIA_ENDPOINT, {
      method: "POST",
      headers: {
        "X-API-Key": config.cartesiaApiKey,
        "Cartesia-Version": "2024-06-10",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model_id: "sonic-turbo",
        transcript: text,
        voice: { mode: "id", id: CARTESIA_VOICE_ID },
        // mulaw non supporté en raw par Cartesia — on reçoit pcm_s16le
        // et on convertit en mulaw avant d'envoyer à Twilio
        output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: 8000 },
        language: "fr",
        speed: 1.4,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (abortedRef.value) return;
    log.error("Erreur réseau Cartesia", err.message);
    throw err;
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "(corps non lisible)");
    log.error(`Erreur Cartesia HTTP ${response.status}`, body);
    throw new Error(`Cartesia HTTP ${response.status}: ${body}`);
  }

  const reader = response.body.getReader();
  // Buffer de report pour gérer les chunks PCM de taille impaire
  let carry = null;
  try {
    while (!abortedRef.value) {
      const { done, value } = await reader.read();
      if (done) break;

      let pcmChunk = Buffer.from(value);
      // Réassembler avec l'octet en suspens du chunk précédent si nécessaire
      if (carry) {
        pcmChunk = Buffer.concat([carry, pcmChunk]);
        carry = null;
      }
      // Conserver le dernier octet si le chunk a une taille impaire
      if (pcmChunk.length % 2 !== 0) {
        carry = pcmChunk.slice(pcmChunk.length - 1);
        pcmChunk = pcmChunk.slice(0, pcmChunk.length - 1);
      }

      if (pcmChunk.length === 0) continue;

      // Conversion PCM s16le → mulaw puis encodage base64 pour Twilio
      onChunk(_pcm16leToMulaw(pcmChunk).toString("base64"));
    }
  } finally {
    reader.releaseLock();
  }
}

// ─── Provider ElevenLabs ────────────────────────────────────────────────────
// POST https://api.elevenlabs.io/v1/text-to-speech/{voiceId}/stream
// ulaw_8000 = mulaw 8kHz — compatible Twilio directement
// Latence ~800ms · Prix ~0,015$/min · Qualité vocale supérieure

async function _streamElevenLabs(text, onChunk, controller, abortedRef) {
  const voiceId = process.env.ELEVENLABS_VOICE_ID;
  if (!voiceId) throw new Error("ELEVENLABS_VOICE_ID non défini");

  let response;
  try {
    response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream`,
      {
        method: "POST",
        headers: {
          "xi-api-key": process.env.ELEVENLABS_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text,
          model_id: "eleven_multilingual_v2",
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
          output_format: "ulaw_8000",
        }),
        signal: controller.signal,
      }
    );
  } catch (err) {
    if (abortedRef.value) return;
    log.error("Erreur réseau ElevenLabs", err.message);
    throw err;
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "(corps non lisible)");
    log.error(`Erreur ElevenLabs HTTP ${response.status}`, body);
    throw new Error(`ElevenLabs HTTP ${response.status}: ${body}`);
  }

  const reader = response.body.getReader();
  try {
    while (!abortedRef.value) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk(Buffer.from(value).toString("base64"));
    }
  } finally {
    reader.releaseLock();
  }
}

// ─── Interface publique ─────────────────────────────────────────────────────

/**
 * Synthétise du texte en audio mulaw 8kHz et streame les chunks vers le callback.
 * Route vers Cartesia ou ElevenLabs selon la variable d'environnement TTS_PROVIDER.
 *
 * @param {string}   text        - Texte à synthétiser
 * @param {function} onChunk     - Appelé avec chaque chunk audio encodé en base64
 * @param {function} onDone      - Appelé quand le streaming est terminé normalement
 * @param {function} [onAbort]   - Appelé synchroniquement avec la fonction abort dès le démarrage,
 *                                 permettant d'interrompre le stream HTTP PENDANT la diffusion.
 * @returns {Promise<function>} Fonction d'abandon (abort) pour interrompre le stream
 */
async function streamTTS(text, onChunk, onDone, onAbort) {
  if (!text || !text.trim()) {
    onDone();
    return () => {};
  }

  const controller = new AbortController();
  // Référence mutable partagée pour signaler l'abandon aux fonctions internes
  const abortedRef = { value: false };

  const abort = () => {
    abortedRef.value = true;
    controller.abort();
  };

  // Exposer abort immédiatement, avant le premier await — permet à l'appelant
  // d'interrompre le fetch réseau PENDANT la diffusion, pas seulement après.
  if (onAbort) onAbort(abort);

  log.info(
    `[${TTS_PROVIDER}] Synthèse : "${text.substring(0, 60).replace(/\n/g, " ")}${text.length > 60 ? "…" : ""}"`
  );

  try {
    if (TTS_PROVIDER === "elevenlabs") {
      await _streamElevenLabs(text, onChunk, controller, abortedRef);
    } else {
      await _streamCartesia(text, onChunk, controller, abortedRef);
    }
  } catch (err) {
    if (!abortedRef.value) throw err;
    return abort;
  }

  if (!abortedRef.value) {
    log.info("Streaming TTS terminé");
    onDone();
  }

  return abort;
}

/**
 * Découpe le texte au premier signe de ponctuation marquant une pause naturelle.
 * Utilisé pour le prefix streaming : démarrer le TTS dès la première phrase.
 *
 * @param {string} text - Texte complet
 * @returns {[string, string]} [première phrase, reste du texte]
 */
function splitAtFirstPunctuation(text) {
  // Chercher la première ponctuation forte, avec au moins 8 caractères avant pour éviter "Oui."
  const match = text.match(/^(.{8,}?[.!?;])\s*([\s\S]*)$/);
  if (match) {
    return [match[1].trim(), match[2].trim()];
  }
  return [text, ""];
}

module.exports = { streamTTS, splitAtFirstPunctuation };
