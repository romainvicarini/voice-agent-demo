// Définitions et implémentations des outils disponibles pour Claude
// Gestion des réservations (stockage en mémoire) + SMS simulé + transfert (Twilio)
"use strict";

const config = require("../config");
const store = require("../services/store");

const log = {
  info: (msg, data) => console.log(`[TOOLS] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  warn: (msg, data) => console.warn(`[TOOLS] ${new Date().toISOString()} — ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[TOOLS] ${new Date().toISOString()} — ${msg}`, data ?? ""),
};

const MAX_TABLES_PER_SLOT = parseInt(process.env.MAX_TABLES_PER_SLOT || "3", 10);

// ─── Normalisation des numéros de téléphone ────────────────────────────────
//
// Convertit un numéro dicté oralement en français vers le format E.164.
// Exemples :
//   "zéro six douze trente-quatre cinquante-six soixante-dix-huit" → "+33612345678"
//   "06 12 34 56 78" → "+33612345678"

// Table mots français → valeurs numériques (0-99), clés sans tirets
const FR_NUMBER_TABLE = {
  // 0-9
  "zéro": 0, "zero": 0, "un": 1, "une": 1, "deux": 2, "trois": 3,
  "quatre": 4, "cinq": 5, "six": 6, "sept": 7, "huit": 8, "neuf": 9,
  // 10-19
  "dix": 10, "onze": 11, "douze": 12, "treize": 13, "quatorze": 14,
  "quinze": 15, "seize": 16, "dix sept": 17, "dix huit": 18, "dix neuf": 19,
  // 20-29
  "vingt": 20, "vingt et un": 21, "vingt deux": 22, "vingt trois": 23,
  "vingt quatre": 24, "vingt cinq": 25, "vingt six": 26, "vingt sept": 27,
  "vingt huit": 28, "vingt neuf": 29,
  // 30-39
  "trente": 30, "trente et un": 31, "trente deux": 32, "trente trois": 33,
  "trente quatre": 34, "trente cinq": 35, "trente six": 36, "trente sept": 37,
  "trente huit": 38, "trente neuf": 39,
  // 40-49
  "quarante": 40, "quarante et un": 41, "quarante deux": 42, "quarante trois": 43,
  "quarante quatre": 44, "quarante cinq": 45, "quarante six": 46, "quarante sept": 47,
  "quarante huit": 48, "quarante neuf": 49,
  // 50-59
  "cinquante": 50, "cinquante et un": 51, "cinquante deux": 52, "cinquante trois": 53,
  "cinquante quatre": 54, "cinquante cinq": 55, "cinquante six": 56, "cinquante sept": 57,
  "cinquante huit": 58, "cinquante neuf": 59,
  // 60-69
  "soixante": 60, "soixante et un": 61, "soixante deux": 62, "soixante trois": 63,
  "soixante quatre": 64, "soixante cinq": 65, "soixante six": 66, "soixante sept": 67,
  "soixante huit": 68, "soixante neuf": 69,
  // 70-79 (français standard : soixante-dix, ...)
  "soixante dix": 70, "soixante et onze": 71, "soixante onze": 71,
  "soixante douze": 72, "soixante treize": 73, "soixante quatorze": 74,
  "soixante quinze": 75, "soixante seize": 76, "soixante dix sept": 77,
  "soixante dix huit": 78, "soixante dix neuf": 79,
  // 80-89 (quatre-vingts)
  "quatre vingts": 80, "quatre vingt": 80,
  "quatre vingt un": 81, "quatre vingt deux": 82, "quatre vingt trois": 83,
  "quatre vingt quatre": 84, "quatre vingt cinq": 85, "quatre vingt six": 86,
  "quatre vingt sept": 87, "quatre vingt huit": 88, "quatre vingt neuf": 89,
  // 90-99 (quatre-vingt-dix)
  "quatre vingt dix": 90, "quatre vingt onze": 91, "quatre vingt douze": 92,
  "quatre vingt treize": 93, "quatre vingt quatorze": 94, "quatre vingt quinze": 95,
  "quatre vingt seize": 96, "quatre vingt dix sept": 97, "quatre vingt dix huit": 98,
  "quatre vingt dix neuf": 99,
};

// Clés triées par longueur décroissante — évite les remplacements partiels
// (ex: "soixante dix sept" doit être traité avant "soixante dix" et "sept")
const SORTED_FR_KEYS = Object.keys(FR_NUMBER_TABLE).sort((a, b) => b.length - a.length);

/**
 * Convertit un numéro de téléphone au format E.164 (+33XXXXXXXXX).
 * Accepte "0612345678", "33612345678", "+33612345678".
 * @param {string} digits - Chaîne numérique brute
 * @returns {string|null}
 */
function toE164(digits) {
  let d = digits.replace(/[^\d]/g, "");
  if (d.startsWith("33") && d.length === 11) d = "0" + d.slice(2);
  if (d.startsWith("0") && d.length === 10) return "+33" + d.slice(1);
  return null;
}

/**
 * Normalise un numéro de téléphone énoncé oralement en français vers E.164.
 * Gère : "zéro six douze...", "06 12 34 56 78", "+33612345678".
 * Retourne null si le numéro ne peut pas être reconnu comme valide.
 * @param {string} text
 * @returns {string|null}
 */
function normalizePhone(text) {
  if (!text) return null;

  // Déjà au format numérique ou E.164 → normaliser directement
  const raw = text.replace(/[\s\-\.]/g, "");
  if (/^\+?\d{10,11}$/.test(raw)) return toE164(raw);

  // Normalisation : minuscules, tirets → espaces, ponctuation → espaces
  let t = text
    .toLowerCase()
    .replace(/[-]/g, " ")
    .replace(/[,;:.!?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Remplacement des mots du plus long au plus court pour éviter les conflits.
  // Deux passes nécessaires : split/join consomme l'espace partagé entre deux mots
  // identiques consécutifs (" zéro zéro " → un seul espace partagé → le 2e mot est raté).
  // La 2e passe rattrape les occurrences qui n'avaient plus leur espace de gauche.
  let padded = " " + t + " ";
  for (let pass = 0; pass < 2; pass++) {
    for (const key of SORTED_FR_KEYS) {
      padded = padded.split(" " + key + " ").join(" " + FR_NUMBER_TABLE[key] + " ");
    }
  }

  // Extraire tous les séquences numériques restantes
  const numbers = padded.match(/\d+/g);
  if (!numbers) return null;

  // Concaténer les valeurs : un nombre < 10 contribue 1 chiffre, >= 10 contribue ses chiffres
  const digits = numbers.map(String).join("");

  // Un numéro français valide fait exactement 10 chiffres
  if (digits.length !== 10) {
    log.warn(`Normalisation téléphone échouée (${digits.length} chiffres) pour : "${text}"`);
    return null;
  }

  return toE164(digits);
}

// ─── Définitions des outils pour l'API Claude ─────────────────────────────────

const toolDefinitions = [
  {
    name: "check_availability",
    description:
      "Vérifie si un créneau est disponible pour une réservation et propose des alternatives proches.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date au format YYYY-MM-DD" },
        time: { type: "string", description: "Heure au format HH:MM" },
        guests: { type: "integer", description: "Nombre de personnes" },
      },
      required: ["date", "time", "guests"],
    },
  },
  {
    name: "create_reservation",
    description:
      "Crée une nouvelle réservation après confirmation orale des détails par le client. Appeler check_availability avant.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date au format YYYY-MM-DD" },
        time: { type: "string", description: "Heure au format HH:MM" },
        guests: { type: "integer", description: "Nombre de personnes" },
        name: { type: "string", description: "Nom du client" },
        phone: { type: "string", description: "Numéro de téléphone du client (oral ou E.164)" },
        occasion: {
          type: "string",
          description: "Occasion spéciale mentionnée par le client : 'anniversaire', 'romantique', 'affaires', ou 'autre'. Laisser vide si aucune.",
          enum: ["anniversaire", "romantique", "affaires", "autre"],
        },
        has_allergies: {
          type: "boolean",
          description: "true si le client a mentionné une allergie alimentaire",
        },
        has_special_needs: {
          type: "boolean",
          description: "true si le client a mentionné un besoin spécial (chaise haute, accès PMR, etc.)",
        },
        notes: {
          type: "string",
          description: "Notes libres capturées pendant l'appel : allergies précises, préférences, demandes spéciales. Maximum 500 caractères.",
        },
      },
      required: ["date", "time", "guests", "name", "phone"],
    },
  },
  {
    name: "modify_reservation",
    description: "Modifie une réservation existante (date, heure ou nombre de personnes).",
    input_schema: {
      type: "object",
      properties: {
        reservation_id: { type: "string", description: "UUID de la réservation" },
        date: { type: "string", description: "Nouvelle date au format YYYY-MM-DD (optionnel)" },
        time: { type: "string", description: "Nouvelle heure au format HH:MM (optionnel)" },
        guests: { type: "integer", description: "Nouveau nombre de personnes (optionnel)" },
      },
      required: ["reservation_id"],
    },
  },
  {
    name: "cancel_reservation",
    description:
      "Annule une réservation. Si reservation_id est fourni, annule cette réservation précise. " +
      "Sinon, annule la dernière réservation confirmée trouvée par nom et téléphone.",
    input_schema: {
      type: "object",
      properties: {
        reservation_id: { type: "string", description: "UUID de la réservation à annuler (optionnel, privilégié si fourni)" },
        name: { type: "string", description: "Nom du client (requis si reservation_id absent)" },
        phone: { type: "string", description: "Numéro de téléphone du client (requis si reservation_id absent)" },
      },
      required: [],
    },
  },
  {
    name: "transfer_to_human",
    description:
      "Transfère l'appel vers un opérateur humain lorsque la demande dépasse les capacités de l'agent.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Raison du transfert (pour le log interne)" },
      },
      required: [],
    },
  },
  {
    name: "end_call",
    description:
      "Raccroche poliment l'appel lorsque la conversation est naturellement terminée. " +
      "Utiliser uniquement après avoir dit au revoir, quand le client n'a plus besoin d'aide. " +
      "Signaux typiques : 'merci', 'au revoir', 'c'est parfait', 'bonne journée'.",
    input_schema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Raison de fin d'appel (ex: 'réservation confirmée', 'client satisfait')",
        },
      },
      required: [],
    },
  },
  {
    name: "get_customer_reservations",
    description:
      "Récupère les réservations futures d'un client à partir de son numéro de téléphone. " +
      "À appeler AVANT create_reservation pour détecter si le client a déjà une réservation future.",
    input_schema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "Numéro de téléphone du client (oral ou E.164)" },
      },
      required: ["phone"],
    },
  },
  {
    name: "send_confirmation_sms",
    description:
      "Envoie un SMS de confirmation de réservation au client. N'appeler que si SMS_ENABLED=true.",
    input_schema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "Numéro de téléphone du client au format E.164" },
        reservation_details: {
          type: "object",
          description: "Détails de la réservation à confirmer",
          properties: {
            date: { type: "string" },
            time: { type: "string" },
            guests: { type: "integer" },
            name: { type: "string" },
          },
          required: ["date", "time", "guests", "name"],
        },
      },
      required: ["phone", "reservation_details"],
    },
  },
];

// ─── Implémentations ───────────────────────────────────────────────────────────

/**
 * Vérifie la disponibilité d'un créneau et propose 4 alternatives (±30min, ±60min).
 */
async function checkAvailability({ date, time, guests }) {
  log.info(`Vérification dispo : ${date} ${time} — ${guests} pers.`);

  const count = store.countAtSlot(config.restaurantId, date, time);
  const available = count < MAX_TABLES_PER_SLOT;

  // Calculer les créneaux alternatifs (±30min et ±60min)
  const [hours, minutes] = time.split(":").map(Number);
  const baseMinutes = hours * 60 + minutes;
  const offsets = [-60, -30, 30, 60];

  const alternatives = offsets
    .map((offset) => {
      const totalMinutes = baseMinutes + offset;
      if (totalMinutes < 0 || totalMinutes >= 24 * 60) return null;

      const h = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
      const m = String(totalMinutes % 60).padStart(2, "0");
      const altTime = `${h}:${m}`;

      return {
        time: altTime,
        available: store.countAtSlot(config.restaurantId, date, altTime) < MAX_TABLES_PER_SLOT,
      };
    })
    .filter(Boolean);

  log.info(`Disponibilité : ${available ? "oui" : "non"} (${count}/${MAX_TABLES_PER_SLOT} tables)`);

  return { available, current_count: count, max_tables: MAX_TABLES_PER_SLOT, alternatives };
}

/**
 * Enregistre une réservation confirmée après normalisation du téléphone.
 */
async function createReservation({ date, time, guests, name, phone, occasion, has_allergies, has_special_needs, notes }) {
  // Normaliser le numéro avant tout (peut être dicté oralement ou déjà en E.164)
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) {
    log.warn(`Numéro de téléphone non reconnu : "${phone}"`);
    return { success: false, error: "Numéro de téléphone non reconnu. Pouvez-vous le répéter ?" };
  }

  log.info(`Création réservation : ${date} ${time} — ${name} (${guests} pers.) — ${normalizedPhone}`);

  const data = {
    restaurant_id: config.restaurantId,
    customer_name: name,
    customer_phone: normalizedPhone,
    date,
    time,
    guests,
  };
  if (occasion) data.occasion = occasion;
  if (has_allergies) data.has_allergies = true;
  if (has_special_needs) data.has_special_needs = true;
  if (notes) data.notes = notes.slice(0, 500);

  const reservationId = store.insertReservation(data);
  log.info(`Réservation créée avec l'ID : ${reservationId}`);

  if (config.smsEnabled) {
    await sendSms(
      normalizedPhone,
      `${config.restaurant.name} - Réservation confirmée ! ` +
        `Le ${date} à ${time} pour ${guests} personne${guests > 1 ? "s" : ""} ` +
        `au nom de ${name}. À bientôt !`
    );
  }

  return { success: true, reservation_id: reservationId };
}

/**
 * Modifie les champs date, time et/ou guests d'une réservation existante.
 */
async function modifyReservation({ reservation_id, date, time, guests }) {
  log.info(`Modification réservation : ${reservation_id}`);

  const updates = { status: "modified" };
  if (date) updates.date = date;
  if (time) updates.time = time;
  if (guests) updates.guests = guests;

  if (!store.updateReservation(config.restaurantId, reservation_id, updates)) {
    return { success: false, error: "Réservation introuvable" };
  }

  log.info(`Réservation ${reservation_id} modifiée`);
  return { success: true };
}

/**
 * Annule une réservation active.
 * - Si reservation_id fourni → annule directement par ID
 * - Sinon → annule la dernière réservation active trouvée par nom + téléphone
 */
async function cancelReservation({ reservation_id, name, phone }) {
  // Annulation ciblée par ID (cas prioritaire)
  if (reservation_id) {
    log.info(`Annulation réservation par ID : ${reservation_id}`);

    if (!store.updateReservation(config.restaurantId, reservation_id, { status: "cancelled" })) {
      log.warn(`Réservation introuvable ou déjà annulée : ${reservation_id}`);
      return { success: false, error: "Réservation introuvable ou déjà annulée" };
    }
    return { success: true };
  }

  // Annulation par nom + téléphone (fallback)
  const normalizedPhone = normalizePhone(phone) ?? phone;
  log.info(`Annulation réservation : ${name} / ${normalizedPhone}`);

  const last = store.findByCustomer(config.restaurantId, { phone: normalizedPhone, name }).at(-1);
  if (!last) {
    log.warn(`Aucune réservation active trouvée pour ${name} / ${normalizedPhone}`);
    return { success: false, error: "Aucune réservation confirmée trouvée" };
  }

  store.updateReservation(config.restaurantId, last.id, { status: "cancelled" });
  log.info(`Réservation annulée : ${last.id}`);
  return { success: true };
}

/**
 * Récupère les réservations futures (confirmées ou modifiées) d'un client par son téléphone.
 * Utilisé avant create_reservation pour avertir le client s'il a déjà une réservation.
 */
async function getCustomerReservations({ phone }) {
  const normalizedPhone = normalizePhone(phone) ?? phone;
  log.info(`Recherche réservations futures : ${normalizedPhone}`);

  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const data = store.findByCustomer(config.restaurantId, { phone: normalizedPhone, fromDate: today });

  return {
    found: data.length > 0,
    reservations: data.map((r) => ({
      reservation_id: r.id,
      date: r.date,
      time: r.time,
      guests: r.guests,
    })),
  };
}

/**
 * Signale à pipeline.js qu'un transfert vers humain est requis.
 * Le pipeline intercepte { transfer: true } pour déclencher le <Dial> Twilio.
 */
async function transferToHuman({ reason } = {}) {
  log.info(`Transfert vers humain${reason ? ` — raison : ${reason}` : ""}`);
  return { transfer: true, phone: config.transferPhoneNumber };
}

/**
 * Signale à pipeline.js que la conversation est terminée et que l'on peut raccrocher.
 * Claude doit avoir dit au revoir avant d'appeler cet outil.
 */
async function endCall({ reason } = {}) {
  log.info(`Fin d'appel${reason ? ` — raison : ${reason}` : ""}`);
  return { end_call: true };
}

/**
 * Envoi de SMS simulé : la démo affiche le message au lieu de l'envoyer.
 * Brancher ici un fournisseur SMS pour un usage réel.
 */
async function sendSms(phone, message) {
  log.info(`[SMS simulé] → ${phone} : ${message}`);
  return { success: true, simulated: true };
}

/**
 * Envoie un SMS de confirmation (seulement si SMS_ENABLED=true).
 */
async function sendConfirmationSms({ phone, reservation_details }) {
  if (!config.smsEnabled) {
    log.info("SMS désactivé (SMS_ENABLED=false) — envoi ignoré");
    return { success: false, reason: "SMS_ENABLED=false" };
  }

  const { date, time, guests, name } = reservation_details;
  return await sendSms(
    phone,
    `${config.restaurant.name} - Réservation confirmée ! ` +
      `Le ${date} à ${time} pour ${guests} personne${guests > 1 ? "s" : ""} ` +
      `au nom de ${name}. À bientôt !`
  );
}

// ─── Client de retour — pré-chargé par le pipeline avant l'accueil ────────────

/**
 * Recherche un client de retour à partir de son numéro de téléphone.
 * Appelé par pipeline.js avant le message d'accueil pour personnaliser l'accueil.
 *
 * @param {string} phone - Numéro E.164 de l'appelant
 * @returns {Promise<{name: string, visit_count: number, last_visit: string}|null>}
 */
async function lookupReturningCustomer(phone) {
  if (!phone || phone === "inconnu") return null;

  const data = store.historyForPhone(config.restaurantId, phone);
  if (data.length === 0) return null;

  return {
    name: data[0].customer_name,
    visit_count: data.length,
    last_visit: data[0].date,
  };
}

// ─── Dispatcher centralisé ────────────────────────────────────────────────────

const toolHandlers = {
  check_availability: checkAvailability,
  get_customer_reservations: getCustomerReservations,
  create_reservation: createReservation,
  modify_reservation: modifyReservation,
  cancel_reservation: cancelReservation,
  transfer_to_human: transferToHuman,
  end_call: endCall,
  send_confirmation_sms: sendConfirmationSms,
};

/**
 * Exécute un outil par son nom avec les paramètres fournis par Claude.
 * @param {string} name   - Nom de l'outil
 * @param {object} input  - Paramètres de l'outil
 * @returns {Promise<object>} Résultat de l'outil
 */
async function executeTool(name, input) {
  const handler = toolHandlers[name];
  if (!handler) {
    log.warn(`Outil inconnu demandé : ${name}`);
    return { error: `Outil inconnu : ${name}` };
  }
  return await handler(input);
}

module.exports = { toolDefinitions, executeTool, normalizePhone, lookupReturningCustomer };
