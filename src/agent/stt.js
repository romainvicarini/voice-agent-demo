// Client Deepgram streaming pour la transcription vocale en temps réel
// Modèle Nova-2, langue française, audio mulaw 8kHz (format Twilio)
// Reconnexion automatique (1 tentative après 500ms) et keepalive ping toutes les 10s
"use strict";

const { createClient, LiveTranscriptionEvents } = require("@deepgram/sdk");
const config = require("../config");

const log = {
  info: (msg, data) => console.log(`[STT] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  warn: (msg, data) => console.warn(`[STT] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[STT] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

// Intervalle du ping keepalive pour éviter la déconnexion idle de Deepgram
const KEEPALIVE_INTERVAL_MS = 10_000;

/**
 * Crée une connexion streaming Deepgram et retourne les méthodes d'interaction.
 *
 * @param {function} onTranscript   - Appelé à chaque résultat partiel ou final (text, isFinal)
 * @param {function} onFinal        - Appelé avec le transcript définitif d'un énoncé complet
 * @param {function} [onFatalError] - Appelé si la reconnexion unique échoue également
 * @returns {{ sendAudio: function, close: function, getTranscriptBuffer: function }}
 */
function createDeepgramStream(onTranscript, onFinal, onFatalError) {
  const deepgram = createClient(config.deepgramApiKey);

  let connection = null;
  let interimBuffer = "";
  let accumulatedFinals = ""; // cumul des segments FINAL au sein d'un même énoncé
  let reconnectAttempted = false;
  let closed = false;
  let keepaliveTimer = null;

  // ─── Keepalive ─────────────────────────────────────────────────────────────

  function startKeepalive() {
    stopKeepalive();
    keepaliveTimer = setInterval(() => {
      if (!connection) return;
      const ready = connection.getReadyState?.() ?? connection.readyState;
      if (ready !== 1) return;
      try {
        // Buffer vide = ping keepalive accepté par Deepgram pour maintenir la connexion
        connection.send(Buffer.alloc(0));
      } catch {
        // Ignorer les erreurs keepalive silencieusement
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  function stopKeepalive() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  // ─── Reconnexion ───────────────────────────────────────────────────────────

  function attemptReconnect(fromConnection) {
    // Ignorer les événements d'une ancienne connexion (après reconnexion réussie)
    if (fromConnection !== connection) return;
    if (closed) return;

    if (reconnectAttempted) {
      // La reconnexion a également échoué → erreur fatale
      log.error("Reconnexion Deepgram échouée — erreur fatale");
      if (onFatalError) onFatalError();
      return;
    }

    reconnectAttempted = true;
    log.info("Tentative de reconnexion Deepgram dans 500ms...");
    setTimeout(() => {
      if (closed) return;
      log.info("Reconnexion Deepgram...");
      connect();
    }, 500);
  }

  // ─── Connexion ─────────────────────────────────────────────────────────────

  function connect() {
    const thisConnection = deepgram.listen.live({
      model: "nova-2",
      language: "fr",
      encoding: "mulaw",
      sample_rate: 8000,
      interim_results: true,
      endpointing: 300,       // Fin d'énoncé détectée après 300ms de silence
      utterance_end_ms: 800,  // Confirmation finale après 800ms — équilibre réactivité/précision
    });

    // Exposer la connexion active pour les gardes anti-fantôme
    connection = thisConnection;

    thisConnection.on(LiveTranscriptionEvents.Open, () => {
      log.info("Connexion Deepgram ouverte");
      // Réinitialiser pour permettre une future reconnexion si nécessaire
      reconnectAttempted = false;
      startKeepalive();
    });

    thisConnection.on(LiveTranscriptionEvents.Transcript, (data) => {
      const transcript = data.channel?.alternatives?.[0]?.transcript ?? "";
      const isFinal = data.is_final ?? false;
      const speechFinal = data.speech_final ?? false;

      // speech_final avec transcript vide = flush de l'accumulateur
      if (!transcript) {
        if (speechFinal && accumulatedFinals) {
          log.info(`speech_final (vide) — flush : "${accumulatedFinals}"`);
          onFinal(accumulatedFinals);
          accumulatedFinals = "";
          interimBuffer = "";
        }
        return;
      }

      log.info(
        `Transcript ${isFinal ? "[FINAL]" : "[interim]"}${speechFinal ? "[speech_final]" : ""} : "${transcript}"`
      );

      if (isFinal) {
        // Accumuler les segments FINAL au sein du même énoncé
        // Deepgram peut envoyer plusieurs FINAL avant speech_final (ex: pause naturelle mid-phrase)
        accumulatedFinals = accumulatedFinals ? `${accumulatedFinals} ${transcript}` : transcript;
        interimBuffer = accumulatedFinals;
      } else {
        // Résultat intermédiaire : préfixer avec les FINALs déjà confirmés
        interimBuffer = accumulatedFinals ? `${accumulatedFinals} ${transcript}` : transcript;
      }

      onTranscript(interimBuffer, isFinal);

      if (speechFinal) {
        const fullText = accumulatedFinals || interimBuffer;
        if (fullText) {
          onFinal(fullText);
        }
        accumulatedFinals = "";
        interimBuffer = "";
      }
    });

    thisConnection.on(LiveTranscriptionEvents.Error, (err) => {
      log.error("Erreur Deepgram", err?.message ?? String(err));
      try {
        log.error("Erreur Deepgram (détail)", JSON.stringify(err, Object.getOwnPropertyNames(err || {})));
      } catch {
        log.error("Erreur Deepgram (détail non sérialisable)", err);
      }
      stopKeepalive();
      attemptReconnect(thisConnection);
    });

    thisConnection.on(LiveTranscriptionEvents.Close, () => {
      log.info("Connexion Deepgram fermée");
      stopKeepalive();
      // Reconnexion uniquement si la fermeture n'est pas intentionnelle
      if (!closed) {
        attemptReconnect(thisConnection);
      }
    });
  }

  connect();

  // ─── Interface publique ────────────────────────────────────────────────────

  return {
    /**
     * Envoie un chunk audio base64 à Deepgram.
     * @param {string} base64Audio
     */
    sendAudio(base64Audio) {
      if (!connection) return;
      // getReadyState() : 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED
      const ready = connection.getReadyState?.() ?? connection.readyState;
      if (ready !== 1) return;
      const buffer = Buffer.from(base64Audio, "base64");
      connection.send(buffer);
    },

    /**
     * Ferme proprement la connexion Deepgram.
     */
    close() {
      closed = true;
      stopKeepalive();
      if (connection) {
        try {
          connection.finish();
        } catch {
          // Ignore si déjà fermée
        }
        connection = null;
      }
    },

    /**
     * Retourne le contenu actuel du buffer de transcript intermédiaire.
     * @returns {string}
     */
    getTranscriptBuffer() {
      return interimBuffer;
    },
  };
}

module.exports = { createDeepgramStream };
