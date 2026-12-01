// Détection d'activité vocale (VAD) basée sur l'énergie RMS
// Traite l'audio mulaw 8kHz reçu de Twilio Media Streams
"use strict";

// En G.711 mulaw (Twilio Media Streams), le silence correspond au byte 0xFF (255).
// La déviation se calcule par rapport à cette valeur, pas par rapport à 128.
// Seuil empirique : parole normale ~40-80, silence ~0.
const VAD_THRESHOLD = parseInt(process.env.VAD_THRESHOLD || "30", 10);
const SPEECH_START_CHUNKS = 3;   // Nombre de chunks actifs consécutifs pour déclencher onSpeechStart
const SILENCE_DURATION_MS = 800; // Durée de silence pour déclencher onSpeechEnd

// Durée d'immunité anti-interruption au démarrage du TTS.
// 1500ms était trop court : le bruit de fond du réseau téléphonique déclenchait
// de fausses interruptions dès que la garde expirait. 3500ms couvre la plupart
// des segments TTS courts sans bloquer les vraies interruptions sur les longs.
const GREETING_GUARD_MS = 3500;
// Durée minimale de parole pour déclencher onSpeechEnd (filtre clics et bruits courts)
const MIN_SPEECH_DURATION_MS = 300;

// ─── Filtre mots parasites ──────────────────────────────────────────────────

// Expressions qui ne doivent pas déclencher un appel LLM (hésitations, bruits courts)
const FILLER_ONLY_RE = /^(euh+|hmm*|hm+|ah+|ben|bah|alors|hein|mmh+|ouais?|ok|d'accord)([.,!?\s]*)?$/i;

/**
 * Vérifie si un transcript est uniquement constitué de mots parasites ou d'hésitations.
 * Dans ce cas, le pipeline doit l'ignorer et rester en LISTENING.
 * @param {string} text - Transcript à analyser
 * @returns {boolean}
 */
function isFillerOnly(text) {
  return FILLER_ONLY_RE.test(text.trim());
}

// ─── Classe VAD ─────────────────────────────────────────────────────────────

class VAD {
  /**
   * @param {object} callbacks
   * @param {function} callbacks.onSpeechStart      - Début de parole détecté
   * @param {function} callbacks.onSpeechEnd        - Fin de parole (silence 800ms)
   * @param {function} callbacks.onInterruption     - Parole détectée pendant la synthèse TTS
   */
  constructor({ onSpeechStart, onSpeechEnd, onInterruption } = {}) {
    this.onSpeechStart = onSpeechStart || (() => {});
    this.onSpeechEnd = onSpeechEnd || (() => {});
    this.onInterruption = onInterruption || (() => {});

    this.isSpeaking = false;
    this.consecutiveActiveChunks = 0;
    this.silenceTimer = null;
    this.isTtsPlaying = false;
    this.ttsStartTime = 0;    // Horodatage du début du TTS (pour la garde anti-interruption)
    this.speechStartTime = 0; // Horodatage du début de parole (pour la durée minimale)
  }

  /**
   * Calcule l'énergie RMS d'un buffer mulaw.
   * En G.711 mulaw (Twilio Media Streams), le silence est encodé comme 0xFF (255).
   * La parole produit des bytes s'éloignant de 0xFF — on mesure cette déviation.
   * Silence → énergie ~0 ; parole normale → énergie ~40-80 ; voix forte → ~100+.
   * @param {Buffer} buffer
   * @returns {number} énergie RMS
   */
  _calculateEnergy(buffer) {
    const MULAW_SILENCE = 0xFF; // byte silence G.711 Twilio
    let sum = 0;
    for (let i = 0; i < buffer.length; i++) {
      const sample = MULAW_SILENCE - buffer[i]; // déviation par rapport au silence
      sum += sample * sample;
    }
    return Math.sqrt(sum / buffer.length);
  }

  /**
   * Informe le VAD si le TTS est en cours de lecture.
   * Enregistre le moment du démarrage pour la garde anti-interruption des 1,5 premières secondes.
   * @param {boolean} playing
   */
  setTtsPlaying(playing) {
    this.isTtsPlaying = playing;
    if (playing) {
      this.ttsStartTime = Date.now();
    }
  }

  /**
   * Traite un chunk audio base64 reçu de Twilio.
   * @param {string} base64Audio - Chunk audio encodé en base64
   */
  processChunk(base64Audio) {
    const buffer = Buffer.from(base64Audio, "base64");
    const energy = this._calculateEnergy(buffer);

    // Pas de porte de bruit ici : avec MULAW_SILENCE=0xFF comme référence, le silence
    // pur a énergie ~0 et doit atteindre le branch else pour démarrer le timer de silence.
    // Un return prématuré sur les chunks silencieux empêcherait onSpeechEnd de se déclencher.

    if (energy > VAD_THRESHOLD) {
      // Activité vocale détectée
      this.consecutiveActiveChunks++;

      // Annuler le timer de silence en cours
      if (this.silenceTimer) {
        clearTimeout(this.silenceTimer);
        this.silenceTimer = null;
      }

      if (!this.isSpeaking && this.consecutiveActiveChunks >= SPEECH_START_CHUNKS) {
        this.isSpeaking = true;
        this.speechStartTime = Date.now();

        if (this.isTtsPlaying) {
          // Garde anti-interruption : ignorer les 1,5 premières secondes du TTS
          // Évite que le retour audio du haut-parleur déclenche immédiatement une interruption
          const ttsElapsed = Date.now() - this.ttsStartTime;
          if (ttsElapsed < GREETING_GUARD_MS) {
            this.isSpeaking = false;
            return;
          }
          // L'utilisateur interrompt la synthèse en cours
          this.onInterruption();
        } else {
          this.onSpeechStart();
        }
      }
    } else {
      // Silence détecté — réinitialiser le compteur de chunks actifs
      this.consecutiveActiveChunks = 0;

      if (this.isSpeaking && !this.silenceTimer) {
        // Démarrer le timer de silence : onSpeechEnd après 800ms sans activité
        this.silenceTimer = setTimeout(() => {
          this.isSpeaking = false;
          this.silenceTimer = null;

          // Durée minimale de parole : filtrer les clics et les bruits de fond courts
          const speechDuration = Date.now() - this.speechStartTime;
          if (speechDuration >= MIN_SPEECH_DURATION_MS) {
            this.onSpeechEnd();
          }
        }, SILENCE_DURATION_MS);
      }
    }
  }

  /**
   * Réinitialise l'état du VAD (à appeler en fin d'appel ou après interruption).
   */
  reset() {
    this.isSpeaking = false;
    this.consecutiveActiveChunks = 0;
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    this.isTtsPlaying = false;
    this.ttsStartTime = 0;
    this.speechStartTime = 0;
  }
}

module.exports = { VAD, isFillerOnly };
