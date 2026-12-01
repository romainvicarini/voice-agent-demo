// Pipeline principal : orchestre le flux STT → LLM → TTS en temps réel
// Machine d'états : IDLE → LISTENING → PROCESSING → SPEAKING → LISTENING…
"use strict";

const fs = require("fs");
const config = require("../config");
const { VAD, isFillerOnly } = require("./vad");
const { createDeepgramStream } = require("./stt");
const { streamTTS, splitAtFirstPunctuation } = require("./tts");
const { buildSystemPrompt, getAgentResponse } = require("./llm");
const store = require("../services/store");
const { lookupReturningCustomer } = require("./tools");
const { matchPrerecorded, getPrerecorded } = require("./prerecorded");

const log = {
  info: (msg, data) => console.log(`[PIPELINE] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  warn: (msg, data) => console.warn(`[PIPELINE] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[PIPELINE] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

// États de la machine d'états
const STATE = {
  IDLE: "IDLE",
  LISTENING: "LISTENING",
  PROCESSING: "PROCESSING",
  SPEAKING: "SPEAKING",
};

// Nombre maximum d'échanges avant transfert forcé
const MAX_TURNS = parseInt(process.env.MAX_TURNS || "20", 10);
// Délai de silence (en secondes) avant raccrochage automatique
const SILENCE_TIMEOUT_MS = parseInt(process.env.SILENCE_TIMEOUT || "30", 10) * 1000;

// Variations du message d'accueil — évite la répétition robotique
const GREETINGS = [
  `${config.restaurant.name}, bonjour !`,
  `Bonjour, restaurant ${config.restaurant.name} !`,
  `Bonjour, ${config.restaurant.name}, que puis-je faire pour vous ?`,
];

// Phrases de remplissage jouées pendant l'appel Claude (évite le silence)
// Courtes et neutres — fonctionnent dans tous les contextes
const FILLERS = ["Un instant...", "Oui...", "Bien..."];

/**
 * Orchestre le pipeline complet pour un appel entrant Twilio Media Streams.
 * @param {WebSocket} ws - WebSocket de la connexion Twilio
 */
async function runPipeline(ws) {
  let state = STATE.IDLE;
  let callSid = null;
  let callerNumber = "inconnu";
  let streamSid = null;
  let outcome = "no_action"; // Résultat final pour le journal d'appel
  let cleanupDone = false;
  let conversationTurns = 0;
  const callStartTime = Date.now();

  // Historique complet de la conversation (mémorisé pour tout l'appel)
  const conversationHistory = [];

  // Infos client de retour — pré-chargées avant l'accueil
  let returningCustomer = null;

  // Référence au stream Deepgram actif
  let deepgramStream = null;

  // Transcript courant (mis à jour par Deepgram)
  let currentTranscript = "";

  // Fonction d'interruption du TTS courant
  let abortCurrentTts = null;

  // Flag d'interruption partagé avec le TTS en cours
  let ttsInterrupted = false;

  // Timer de silence — raccrochage automatique après SILENCE_TIMEOUT_MS sans parole
  let silenceTimer = null;

  // ─── Gestion du timer de silence ─────────────────────────────────────────

  function resetSilenceTimer() {
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(async () => {
      if (state !== STATE.LISTENING) return;
      log.info("Timeout de silence — aucune parole détectée");
      outcome = "timeout";
      await speak("Je ne vous entends pas. N'hésitez pas à rappeler. Au revoir !");
      try {
        ws.close();
      } catch {
        // Ignore
      }
    }, SILENCE_TIMEOUT_MS);
  }

  function stopSilenceTimer() {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  }

  // ─── Envoi audio vers Twilio ───────────────────────────────────────────────

  function sendAudioToTwilio(base64Audio) {
    if (ws.readyState !== 1) return; // 1 = WebSocket.OPEN
    ws.send(
      JSON.stringify({
        event: "media",
        streamSid,
        media: { payload: base64Audio },
      })
    );
  }

  function sendClearToTwilio() {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify({ event: "clear", streamSid }));
  }

  // ─── Lecture d'un fichier audio pré-enregistré ────────────────────────────

  /**
   * Joue un fichier .mulaw pré-enregistré directement via Twilio Media Streams.
   * Contourne entièrement le TTS — latence quasi nulle.
   * Attend la durée réelle de lecture avant de repasser en LISTENING, afin que le VAD
   * ne traite pas l'audio entrant comme de la parole utilisateur pendant la diffusion.
   * @param {string} filePath - Chemin absolu du fichier .mulaw
   */
  async function speakPrerecorded(filePath) {
    state = STATE.SPEAKING;
    // Ne pas activer isTtsPlaying : l'audio mulaw est déjà envoyé en une seule trame et
    // ne peut pas être annulé. isTtsPlaying=true déclencherait onInterruption après
    // GREETING_GUARD_MS, ce qui appellerait sendClearToTwilio() et couperait l'audio
    // encore en cours de lecture dans le buffer Twilio.
    // L'état SPEAKING suffit : onSpeechEnd vérifie state===LISTENING avant de traiter.
    ttsInterrupted = false;

    log.info(`Prerecorded : ${require("path").basename(filePath)}`);

    try {
      const audio = fs.readFileSync(filePath);
      sendAudioToTwilio(audio.toString("base64"));

      // Maintenir SPEAKING pendant la durée réelle de la lecture
      // mulaw G.711 8kHz = exactement 8 000 octets par seconde
      const isBuffer = Buffer.isBuffer(audio);
      const byteLength = isBuffer ? audio.length : Buffer.byteLength(String(audio));
      const durationMs = Math.ceil((byteLength / 8000) * 1000);
      log.info(
        `Prerecorded durée — isBuffer: ${isBuffer}, typeof: ${typeof audio}, ` +
        `audio.length: ${audio.length}, byteLength retenu: ${byteLength}, ` +
        `durationMs: ${durationMs}, état avant timer: ${state}`
      );
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      log.info(`Prerecorded timer expiré — durationMs attendu: ${durationMs}, état: ${state}`);
    } catch (err) {
      log.error("Erreur lecture fichier prerecorded", err.message);
    } finally {
      vad.setTtsPlaying(false);
      if (state === STATE.SPEAKING) state = STATE.LISTENING;
      log.info(`Prerecorded finally — état final: ${state}`);
    }
  }

  // ─── Synthèse vocale avec prefix streaming ─────────────────────────────────

  /**
   * Synthétise et joue un texte complet.
   * Vérifie d'abord si une phrase pré-enregistrée correspond au texte.
   * Si oui, joue le fichier audio directement. Sinon, utilise le TTS Cartesia.
   * @param {string} text - Texte à prononcer
   */
  async function speak(text) {
    if (!text || !text.trim()) return;

    // Court-circuit : fichier pré-enregistré si l'intention est reconnue
    const prerecordedPath = matchPrerecorded(text);
    if (prerecordedPath) {
      await speakPrerecorded(prerecordedPath);
      return;
    }

    state = STATE.SPEAKING;
    vad.setTtsPlaying(true);
    ttsInterrupted = false;

    log.info(`Prononciation : "${text.substring(0, 80).replace(/\n/g, " ")}${text.length > 80 ? "…" : ""}"`);

    const [prefix, remainder] = splitAtFirstPunctuation(text);

    try {
      await speakSegment(prefix);
      if (!ttsInterrupted && remainder) {
        await speakSegment(remainder);
      }
    } catch (err) {
      if (!ttsInterrupted) {
        log.error("Erreur TTS", err.message);
        log.warn("Tour silencieux — impossible de basculer sur Twilio Say depuis WebSocket");
      }
    } finally {
      abortCurrentTts = null;
      if (!ttsInterrupted) {
        vad.setTtsPlaying(false);
        if (state === STATE.SPEAKING) {
          state = STATE.LISTENING;
        }
      }
    }
  }

  /**
   * Synthétise et joue un segment de texte via le provider TTS actif.
   * @param {string} segment
   */
  async function speakSegment(segment) {
    if (!segment || ttsInterrupted) return;

    await streamTTS(
      segment,
      (chunk) => {
        if (ttsInterrupted) return;
        sendAudioToTwilio(chunk);
      },
      () => {
        log.info("Segment TTS terminé");
      },
      // Callback synchrone : abortCurrentTts est défini AVANT le premier await interne,
      // ce qui permet d'interrompre le fetch réseau Cartesia en plein streaming.
      (abortFn) => {
        abortCurrentTts = abortFn;
      }
    );
  }

  /**
   * Joue un court mot de remplissage pendant que Claude réfléchit.
   * Élimine le silence perçu par l'utilisateur entre sa parole et la réponse.
   * L'état reste PROCESSING — le VAD ne traite pas les chunks dans cet état.
   * Premier tour : pas de filler ("Un instant" après "bonjour" serait bizarre).
   */
  async function playFiller() {
    if (conversationTurns === 1) return;
    const filler = FILLERS[Math.floor(Math.random() * FILLERS.length)];
    log.info(`Filler TTS : "${filler}"`);
    try {
      await streamTTS(
        filler,
        (chunk) => sendAudioToTwilio(chunk),
        () => {}
      );
    } catch (err) {
      // Ne jamais bloquer Claude sur une erreur de filler
      log.warn("Erreur filler TTS (ignorée)", err.message);
    }
  }

  // ─── Traitement du transcript (PROCESSING → SPEAKING) ─────────────────────

  async function processTranscript(transcript) {
    if (!transcript.trim()) {
      state = STATE.LISTENING;
      return;
    }

    // Annuler le timer de silence dès que l'utilisateur parle
    stopSilenceTimer();

    log.info(`Transcript reçu pour traitement : "${transcript}"`);
    state = STATE.PROCESSING;

    // Incrémenter le compteur de tours
    conversationTurns++;

    // Vérifier la limite de tours avant d'appeler Claude
    if (conversationTurns >= MAX_TURNS) {
      log.info(`Limite de ${MAX_TURNS} tours atteinte — transfert`);
      outcome = "transferred";
      await speak("Je vais vous transférer à notre équipe pour finaliser.");
      await transferCall();
      return;
    }

    // Ajouter le tour utilisateur à l'historique complet
    conversationHistory.push({ role: "user", content: transcript });

    // ── Filler : lancé en parallèle avec Claude pour masquer la latence ──────
    // On ne fait PAS await ici — le filler et l'appel Claude tournent simultanément.
    // Le prefix TTS ne démarre qu'une fois le filler terminé (fillerPromise.then).
    const fillerPromise = playFiller();
    let fillerDone = false;
    fillerPromise.then(() => { fillerDone = true; });

    // ── Prompt système — construit une fois par échange ──────────────────────
    const today = new Date().toLocaleDateString("fr-FR", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    let systemPrompt = buildSystemPrompt(config.restaurant);
    systemPrompt += `\nAujourd'hui nous sommes le ${today}.`;

    if (returningCustomer) {
      systemPrompt +=
        `\nContexte client : ${returningCustomer.name} appelle pour la ${returningCustomer.visit_count}e fois.` +
        ` Dernière visite le ${returningCustomer.last_visit}.` +
        ` Tu peux l'accueillir personnellement si la conversation le permet (ex: "Ravi de vous retrouver !").` +
        ` Son nom est déjà connu — inutile de le redemander pour une nouvelle réservation.`;
    }

    // Accumulateur pour le prefix streaming depuis le flux LLM
    let llmAccumulator = "";
    let prefixTtsStarted = false;
    let remainderBuffer = "";
    let llmFullText = "";

    // Promise pour synchroniser la fin du TTS du préfixe
    let resolvePrefixTts = null;
    const prefixTtsPromise = new Promise((resolve) => {
      resolvePrefixTts = resolve;
    });

    const onTextChunk = (chunk) => {
      llmFullText += chunk;

      if (!prefixTtsStarted) {
        llmAccumulator += chunk;

        const [prefix, rest] = splitAtFirstPunctuation(llmAccumulator);

        if (rest !== "" || llmAccumulator.length > 120) {
          prefixTtsStarted = true;
          const textToSpeak = rest !== "" ? prefix : llmAccumulator;
          remainderBuffer = rest;

          log.info(`Prefix TTS démarré : "${textToSpeak.substring(0, 60)}…"`);

          // Démarrer le TTS du préfixe : attendre la fin du filler si encore en cours
          const launchPrefixTts = () => {
            state = STATE.SPEAKING;
            vad.setTtsPlaying(true);
            ttsInterrupted = false;

            streamTTS(
              textToSpeak,
              (audioChunk) => {
                if (ttsInterrupted) return;
                sendAudioToTwilio(audioChunk);
              },
              () => { resolvePrefixTts(); },
              (abortFn) => { abortCurrentTts = abortFn; }
            ).catch((err) => {
              if (!ttsInterrupted) log.error("Erreur prefix TTS", err.message);
              resolvePrefixTts();
            });
          };

          if (fillerDone) {
            launchPrefixTts();
          } else {
            fillerPromise.then(launchPrefixTts);
          }
        }
      } else {
        remainderBuffer += chunk;
      }
    };

    let transferRequested = false;
    let endCallRequested = false;

    try {
      const result = await getAgentResponse(conversationHistory, onTextChunk, systemPrompt);
      transferRequested = result.transferRequested;
      endCallRequested = result.endCallRequested;
      llmFullText = result.text;

      // Mettre à jour outcome selon les outils exécutés par Claude
      if (result.toolOutcome) outcome = result.toolOutcome;

      // Ajouter la réponse de l'assistant à l'historique complet
      conversationHistory.push({ role: "assistant", content: llmFullText });
    } catch (err) {
      log.error("Erreur Claude API", err.message);
      conversationHistory.push({
        role: "assistant",
        content: "Je rencontre une difficulté technique. Je vous transfère.",
      });
      outcome = "transferred";
      await speak(
        "Je rencontre une difficulté technique. Je vous transfère vers un membre de notre équipe."
      );
      await transferCall();
      return;
    }

    if (transferRequested) {
      outcome = "transferred";
      if (prefixTtsStarted) await prefixTtsPromise;
      await speak("Je vous transfère vers un membre de notre équipe. Un instant s'il vous plaît.");
      await transferCall();
      return;
    }

    if (endCallRequested) {
      outcome = "completed";
      // Attendre la fin du TTS du préfixe (le au revoir de Claude)
      if (prefixTtsStarted) await prefixTtsPromise;

      const goodbyePath = getPrerecorded("goodbye");
      if (goodbyePath) {
        // Fichier pré-enregistré disponible — remplace le TTS du reste
        if (!ttsInterrupted) await speakPrerecorded(goodbyePath);
      } else {
        // Fallback : jouer le reste du texte Claude via TTS
        if (!ttsInterrupted && remainderBuffer.trim()) {
          await speak(remainderBuffer.trim());
        } else if (!prefixTtsStarted && llmFullText) {
          await speak(llmFullText);
        }
      }
      await hangupCall();
      return;
    }

    // Attendre la fin du TTS du préfixe avant de jouer le reste
    if (prefixTtsStarted) {
      await prefixTtsPromise;
    }

    // Jouer le reste du texte LLM
    if (!ttsInterrupted && remainderBuffer.trim()) {
      await speak(remainderBuffer.trim());
    } else if (!prefixTtsStarted && llmFullText) {
      await speak(llmFullText);
    } else if (!ttsInterrupted) {
      abortCurrentTts = null;
      vad.setTtsPlaying(false);
      state = STATE.LISTENING;
    }

    // Traiter le transcript capturé pendant SPEAKING/PROCESSING
    // (ex: utilisateur parle pendant la synthèse ou pendant l'appel Claude)
    if (state === STATE.LISTENING && currentTranscript.trim()) {
      const queued = currentTranscript.trim();
      currentTranscript = "";
      if (!isFillerOnly(queued)) {
        log.info(`Traitement du transcript en attente : "${queued}"`);
        processTranscript(queued).catch((err) => {
          log.error("Erreur processTranscript (transcript en attente)", err.message);
        });
        return; // processTranscript appellera resetSilenceTimer en fin d'échange
      }
    }

    // Redémarrer le timer de silence après chaque échange
    if (state === STATE.LISTENING) {
      resetSilenceTimer();
    }
  }

  // ─── Transfert vers humain via l'API REST Twilio ───────────────────────────

  async function transferCall() {
    log.info(`Transfert vers ${config.transferPhoneNumber}`);

    if (!callSid) {
      log.warn("callSid inconnu — impossible de transférer");
      return;
    }

    try {
      const twilio = require("twilio");
      const twilioClient = twilio(config.twilioAccountSid, config.twilioAuthToken);

      await twilioClient.calls(callSid).update({
        twiml: `<?xml version="1.0" encoding="UTF-8"?><Response><Dial>${config.transferPhoneNumber}</Dial></Response>`,
      });

      log.info("Transfert Twilio initié via API REST");
    } catch (err) {
      log.error("Erreur lors du transfert Twilio", err.message);
    }

    try {
      ws.close();
    } catch {
      // Ignore
    }
  }

  // ─── Raccrochage propre via l'API REST Twilio ──────────────────────────────

  async function hangupCall() {
    log.info("Raccrochage de l'appel");

    if (callSid) {
      try {
        const twilio = require("twilio");
        const twilioClient = twilio(config.twilioAccountSid, config.twilioAuthToken);
        await twilioClient.calls(callSid).update({ status: "completed" });
        log.info("Raccrochage Twilio envoyé via API REST");
      } catch (err) {
        log.error("Erreur lors du raccrochage Twilio", err.message);
      }
    }

    try {
      ws.close();
    } catch {
      // Ignore
    }
  }

  // ─── Gestion de l'erreur fatale Deepgram ──────────────────────────────────

  async function onDeepgramFatalError() {
    if (cleanupDone) return;
    log.error("Erreur fatale Deepgram — transfert d'urgence");
    outcome = "transferred";

    ttsInterrupted = true;
    if (abortCurrentTts) {
      abortCurrentTts();
      abortCurrentTts = null;
    }
    sendClearToTwilio();
    vad.setTtsPlaying(false);
    state = STATE.SPEAKING;

    try {
      await speak("Je rencontre un problème technique, je vous transfère.");
      await transferCall();
    } catch (err) {
      log.error("Erreur lors de la gestion d'erreur fatale Deepgram", err.message);
      try {
        ws.close();
      } catch {
        // Ignore
      }
    }
  }

  // ─── VAD ──────────────────────────────────────────────────────────────────
  //
  // Rôle du VAD : détecter les INTERRUPTIONS uniquement (user parle pendant TTS).
  // La détection de fin de parole est déléguée à Deepgram (speech_final) — plus
  // fiable que l'énergie RMS qui oscille avec le bruit de fond du réseau téléphonique.

  const vad = new VAD({
    onSpeechStart: () => {
      log.info("Début de parole détecté par VAD");
      resetSilenceTimer();
    },

    // onSpeechEnd sert de fallback : si speech_final Deepgram n'arrive pas (rare),
    // on tente de traiter le transcript disponible. La garde state===LISTENING
    // prévient le double traitement si Deepgram a déjà déclenché.
    onSpeechEnd: () => {
      log.info("Fin de parole détectée par VAD (fallback)");
      if (state !== STATE.LISTENING) return;
      const transcript = currentTranscript.trim();
      if (!transcript || isFillerOnly(transcript)) return;
      currentTranscript = "";
      processTranscript(transcript).catch((err) => {
        log.error("Erreur processTranscript (VAD fallback)", err.message);
      });
    },

    onInterruption: () => {
      log.info("Interruption détectée — arrêt du TTS");

      ttsInterrupted = true;
      if (abortCurrentTts) {
        abortCurrentTts();
        abortCurrentTts = null;
      }

      sendClearToTwilio();
      vad.setTtsPlaying(false);
      state = STATE.LISTENING;
    },
  });

  // ─── Initialisation Deepgram ───────────────────────────────────────────────
  //
  // speech_final = Deepgram est certain que l'énoncé est terminé (1200ms de silence).
  // C'est le DÉCLENCHEUR PRINCIPAL de processTranscript — remplace le VAD onSpeechEnd
  // qui était trop sensible au bruit de fond du réseau téléphonique.

  deepgramStream = createDeepgramStream(
    (text, isFinal) => {
      // Résultats intermédiaires et finaux : mise à jour du buffer courant
      if (isFinal) currentTranscript = text;
    },
    (finalText) => {
      // speech_final reçu → traiter immédiatement si on est en écoute
      currentTranscript = finalText;

      if (state !== STATE.LISTENING) {
        // Parole reçue pendant SPEAKING (prerecorded) ou PROCESSING :
        // le transcript est mémorisé dans currentTranscript.
        // Le VAD fallback (onSpeechEnd) ou le prochain speech_final le traitera
        // dès que state sera LISTENING.
        log.info(`speech_final reçu en état ${state} — mis en attente : "${finalText.trim()}"`);
        return;
      }

      const transcript = finalText.trim();
      if (!transcript) return;

      if (isFillerOnly(transcript)) {
        log.info(`Transcript ignoré (mots parasites) : "${transcript}"`);
        currentTranscript = "";
        return;
      }

      log.info(`[Deepgram speech_final] Traitement : "${transcript}"`);
      currentTranscript = "";
      processTranscript(transcript).catch((err) => {
        log.error("Erreur processTranscript (speech_final)", err.message);
      });
    },
    onDeepgramFatalError
  );

  // ─── Gestion des messages WebSocket Twilio ─────────────────────────────────

  ws.on("message", async (data) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }

    switch (message.event) {
      case "start": {
        callSid = message.start.callSid;
        streamSid = message.start.streamSid;

        callerNumber =
          message.start.customParameters?.callerNumber ||
          message.start.customParameters?.From ||
          "inconnu";

        log.info(`Stream démarré — callSid: ${callSid}, caller: ${callerNumber}`);

        // Recherche client de retour avant l'accueil pour personnaliser la conversation
        try {
          returningCustomer = await lookupReturningCustomer(callerNumber);
          if (returningCustomer) {
            log.info(
              `Client de retour : ${returningCustomer.name}, ${returningCustomer.visit_count} visite(s)`
            );
          }
        } catch (err) {
          log.warn("Erreur lookup client de retour (ignorée)", err.message);
        }

        state = STATE.LISTENING;

        // Accueil : fichier pré-enregistré si disponible, sinon TTS aléatoire
        const welcomePath = getPrerecorded("welcome");
        if (welcomePath) {
          await speakPrerecorded(welcomePath);
        } else {
          const greeting = GREETINGS[Math.floor(Math.random() * GREETINGS.length)];
          await speak(greeting);
        }

        resetSilenceTimer();
        break;
      }

      case "media": {
        const payload = message.media.payload;

        if (deepgramStream) {
          deepgramStream.sendAudio(payload);
        }

        // VAD uniquement en LISTENING ou SPEAKING (pas pendant PROCESSING)
        if (state === STATE.LISTENING || state === STATE.SPEAKING) {
          vad.processChunk(payload);
        }
        break;
      }

      case "stop": {
        log.info("Événement 'stop' Twilio reçu");
        await cleanup();
        break;
      }

      default:
        break;
    }
  });

  ws.on("close", async () => {
    log.info("WebSocket fermé par Twilio");
    await cleanup();
  });

  ws.on("error", (err) => {
    log.error("Erreur WebSocket", err.message);
  });

  // ─── Nettoyage en fin d'appel ──────────────────────────────────────────────

  async function cleanup() {
    if (cleanupDone) return;
    cleanupDone = true;

    log.info(`Nettoyage du pipeline — outcome: ${outcome}, tours: ${conversationTurns}`);

    state = STATE.IDLE;

    stopSilenceTimer();

    if (abortCurrentTts) {
      abortCurrentTts();
      abortCurrentTts = null;
    }

    if (deepgramStream) {
      deepgramStream.close();
      deepgramStream = null;
    }

    vad.reset();

    if (callSid) {
      const durationSeconds = Math.floor((Date.now() - callStartTime) / 1000);
      store.logCall({
        restaurant_id: config.restaurantId,
        caller_number: callerNumber,
        duration_seconds: durationSeconds,
        turns: conversationTurns,
        outcome,
        tts_provider: config.ttsProvider,
      });
    }
  }
}

module.exports = { runPipeline };
