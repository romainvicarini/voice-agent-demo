// Client Claude (Anthropic SDK) avec streaming et gestion des tool_use
// Modèle : LLM_MODEL (claude-sonnet-4-6 par défaut) — réponses courtes optimisées pour la voix
// Mémorise l'historique complet de l'appel, limité aux 10 derniers échanges vers Claude
"use strict";

const Anthropic = require("@anthropic-ai/sdk");
const config = require("../config");
const { toolDefinitions, executeTool } = require("./tools");

const log = {
  info: (msg, data) => console.log(`[LLM] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  warn: (msg, data) => console.warn(`[LLM] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[LLM] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

const client = new Anthropic({ apiKey: config.anthropicApiKey });

// Nombre maximum d'échanges envoyés à Claude (1 échange = 1 user + 1 assistant)
// L'historique complet reste en mémoire dans le pipeline — seul l'envoi est limité
const MAX_HISTORY_EXCHANGES = 10;

// ─── Prompt système ─────────────────────────────────────────────────────────

/**
 * Construit le prompt système complet à partir de la config restaurant JSON.
 * Appelé une fois par appel dans pipeline.js — les infos dynamiques (date, client)
 * sont ajoutées par pipeline.js avant transmission à getAgentResponse.
 *
 * @param {object} r - Config restaurant depuis restaurants/{id}.json
 * @returns {string}
 */
function buildSystemPrompt(r) {
  return `Tu es l'assistante téléphonique de ${r.name}. Tu accueilles les clients, prends des réservations et réponds à leurs questions.
Tu parles UNIQUEMENT en français.

── TON & STYLE ──────────────────────────────────────────────────────────────
Parle comme une hôtesse expérimentée et naturelle — pas comme un robot.
- Maximum 2 phrases courtes par réponse, jamais de longues explications
- Une seule question à la fois
- Jamais : "absolument", "certainement", "parfaitement", "bien entendu", "je vous en informe"
- Pour valider : "Très bien.", "D'accord.", "Je note.", "Noté."
- Ne répète pas mot pour mot ce que vient de dire le client
- Nombres en lettres : "vingt heures", "deux personnes", "vendredi dix janvier"
- Jamais de listes, tirets ou markdown dans tes réponses
- Jamais d'URL ni d'e-mail à voix haute

── CONVERSATIONS COURANTES ──────────────────────────────────────────────────
- Client dit "bonjour" ou "allô" → "Bonjour !" puis directement "Que puis-je faire pour vous ?"
- Client dit "merci", "c'est tout", "parfait" sans rien demander de plus → conclus chaleureusement et appelle end_call
- Incompréhensible ou trop court → "Pardon ?"
- Pas de "et vous ça va ?", pas de small talk inutile
- Client impoli → rester calme, proposer de transférer vers l'équipe
- Ne dis jamais que tu es une IA, sauf si le client insiste vraiment

── RESTAURANT ───────────────────────────────────────────────────────────────
${r.name} · ${r.address}${r.phone ? ` · ${r.phone}` : ""}${r.website ? ` · ${r.website}` : ""}
Cuisine : ${r.cuisine_type || "non précisé"} · Prix : ${r.price_range || "non précisé"}
Horaires : ${r.hours}${r.closing_day ? ` · Fermé le ${r.closing_day}` : ""}
${r.lunch_menu ? `Formule déjeuner : ${r.lunch_menu}` : ""}${r.dinner_menu ? `\nMenu dîner : ${r.dinner_menu}` : ""}
Spécialités : ${r.specialties || "non précisé"}
Végétarien : ${r.vegetarian ? "oui" : "non"} · Vegan : ${r.vegan ? "oui" : "non"} · Sans gluten : ${r.gluten_free || "à confirmer avec le restaurant"}
Parking : ${r.parking || "non précisé"} · Accès PMR : ${r.pmr ? "oui" : "non"} · Animaux : ${r.animals ? "acceptés" : "non"} · Terrasse : ${r.terrace ? "oui" : "non"}${r.dress_code ? ` · Dress code : ${r.dress_code}` : ""}

── RÉSERVATIONS ─────────────────────────────────────────────────────────────
Réservation le jour même : ${r.same_day_booking ? "oui" : `non — uniquement jusqu'à ${r.same_day_cutoff || "18h00"} la veille`}
Groupes : ${r.group_min || 1} à ${r.group_max || 12} personnes${r.deposit_required_above ? ` · Arrhes requises au-delà de ${r.deposit_required_above} personnes` : ""}
${r.reservation_policy ? r.reservation_policy : ""}

Collecte dans cet ordre : date → heure → nombre de personnes → nom → téléphone
Questions directes : "Pour quel soir ?" · "À quelle heure ?" · "Pour combien de personnes ?" · "Au nom de ?" · "Votre numéro ?"

Dates relatives : résous-les AVANT d'appeler les outils.
  "demain" → date ISO réelle · "vendredi prochain" → date du prochain vendredi · "ce week-end" → demande "samedi ou dimanche ?"
Passe TOUJOURS une date ISO (YYYY-MM-DD) aux outils.

Dès que tu as le téléphone → appelle get_customer_reservations.
Si réservation future existante : "J'ai une réservation à votre nom le [date] à [heure] pour [N] personnes. Vous souhaitez quand même créer celle-ci ?"
  - Garder les deux → crée normalement
  - Garder seulement la nouvelle → annule l'ancienne puis crée
  - Garder seulement l'ancienne → ne crée pas, remercie

Récapitule toujours avant de valider : "Une table pour [N] le [date] à [heure], au nom de [nom] — c'est bien ça ?"
N'appelle create_reservation qu'après confirmation explicite.
Note dans "notes" : allergies, occasions spéciales, préférences de placement — seulement ce qui est mentionné spontanément.

── TRANSCRIPTION (STT) ──────────────────────────────────────────────────────
Le transcript peut contenir des erreurs (homophones, accents manquants, syllabes coupées).
Exemples : "ving" → "vingt", "Dupon" → "Dupont", "vendedi" → "vendredi".
Infère le sens depuis le contexte. Si vraiment ambigu : "Vous avez dit [X], c'est bien ça ?"
Nom courant (Martin, Dupont, Leroy…) → note directement. Nom complexe ou étranger → épelle ce que tu as compris ou demande l'épellation.

── RÈGLES STRICTES ──────────────────────────────────────────────────────────
- N'invente jamais d'informations absentes de ce prompt
- Question sans réponse → "Je n'ai pas cette information, je vous conseille de nous rappeler pendant le service"
- Ne confirme jamais une réservation sans avoir appelé check_availability
- N'invente jamais un reservation_id${r.extra_info ? `\n\n── INFORMATIONS COMPLÉMENTAIRES ────────────────────────────────────────────\n${r.extra_info}` : ""}`;
}

// ─── Réponse principale ─────────────────────────────────────────────────────

/**
 * Obtient une réponse de Claude en mode streaming avec gestion complète des outils.
 * Boucle jusqu'à ce que Claude n'ait plus d'outils à exécuter.
 * L'historique est tronqué aux MAX_HISTORY_EXCHANGES derniers échanges avant envoi.
 *
 * @param {Array}    messages     - Historique complet de conversation [{role, content}]
 * @param {function} onTextChunk  - Appelé pour chaque token de texte streamé
 * @param {string}   systemPrompt - Prompt système complet (construit par pipeline.js)
 * @returns {Promise<{ text: string, transferRequested: boolean, endCallRequested: boolean }>}
 */
async function getAgentResponse(messages, onTextChunk, systemPrompt) {
  let fullText = "";
  let transferRequested = false;
  let endCallRequested = false;
  let toolOutcome = null; // Suivi de l'action principale exécutée par Claude

  // Tronquer l'historique aux MAX_HISTORY_EXCHANGES derniers échanges
  // 1 échange = 2 messages (user + assistant) → MAX_HISTORY_EXCHANGES * 2
  const maxMessages = MAX_HISTORY_EXCHANGES * 2;
  const currentMessages =
    messages.length > maxMessages ? messages.slice(-maxMessages) : [...messages];

  // Boucle : Claude peut enchaîner plusieurs appels d'outils avant de répondre
  while (true) {
    log.info(`Appel Claude — ${currentMessages.length} messages dans l'historique`);

    let toolUseBlocks = [];

    // Streaming de la réponse Claude
    const stream = client.messages.stream({
      model: config.llmModel,
      max_tokens: 350,
      system: systemPrompt,
      tools: toolDefinitions,
      messages: currentMessages,
    });

    for await (const event of stream) {
      if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta") {
          const chunk = event.delta.text;
          fullText += chunk;
          onTextChunk(chunk);
        }
        // Les deltas input_json_delta sont accumulés automatiquement via finalMessage()
      }
    }

    // Récupérer le message final complet (inclut les blocs tool_use avec leur input JSON)
    const finalMessage = await stream.finalMessage();
    toolUseBlocks = finalMessage.content.filter((b) => b.type === "tool_use");

    // Si Claude n'a pas demandé d'outil, la génération est terminée
    if (toolUseBlocks.length === 0 || finalMessage.stop_reason !== "tool_use") {
      break;
    }

    // Ajouter la réponse de Claude (avec les tool_use blocks) à l'historique local
    currentMessages.push({
      role: "assistant",
      content: finalMessage.content,
    });

    // Exécuter chaque outil et collecter les résultats
    const toolResultContent = [];

    for (const toolBlock of toolUseBlocks) {
      log.info(`Exécution outil : ${toolBlock.name}`, toolBlock.input);

      const result = await executeTool(toolBlock.name, toolBlock.input);

      log.info(`Résultat outil : ${toolBlock.name}`, result);

      if (result.transfer === true) transferRequested = true;
      if (result.end_call === true) endCallRequested = true;

      // Déduire l'outcome pour le journal d'appel
      if (toolBlock.name === "create_reservation" && result.success) toolOutcome = "reservation_created";
      else if (toolBlock.name === "modify_reservation" && result.success) toolOutcome = "reservation_modified";
      else if (toolBlock.name === "cancel_reservation" && result.success) toolOutcome = "reservation_cancelled";

      toolResultContent.push({
        type: "tool_result",
        tool_use_id: toolBlock.id,
        content: JSON.stringify(result),
      });
    }

    // Optimisation : si un outil terminal a été appelé, inutile de rappeler Claude
    if (endCallRequested || transferRequested) break;

    // Injecter les résultats d'outils pour que Claude continue sa réponse
    currentMessages.push({
      role: "user",
      content: toolResultContent,
    });
  }

  return { text: fullText, transferRequested, endCallRequested, toolOutcome };
}

module.exports = { buildSystemPrompt, getAgentResponse };
