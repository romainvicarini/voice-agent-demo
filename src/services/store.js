// Stockage en mémoire des réservations et des appels (remplace la base de données de production)
// Les données sont perdues au redémarrage : suffisant pour une démo et pour les tests
"use strict";

const { randomUUID } = require("crypto");

const reservations = [];
const callLogs = [];

const ACTIVE = ["confirmed", "modified"];

/**
 * Nombre de réservations actives sur un créneau précis.
 * @returns {number}
 */
function countAtSlot(restaurantId, date, time) {
  return reservations.filter(
    (r) => r.restaurant_id === restaurantId && r.date === date && r.time === time && ACTIVE.includes(r.status)
  ).length;
}

/**
 * Insère une réservation confirmée et retourne son identifiant.
 * @returns {string}
 */
function insertReservation(data) {
  const id = randomUUID();
  reservations.push({ id, status: "confirmed", created_at: new Date().toISOString(), ...data });
  return id;
}

/**
 * Met à jour une réservation active. Retourne false si elle n'existe pas ou n'est plus active.
 * @returns {boolean}
 */
function updateReservation(restaurantId, id, updates) {
  const r = reservations.find((x) => x.id === id && x.restaurant_id === restaurantId && ACTIVE.includes(x.status));
  if (!r) return false;
  Object.assign(r, updates, { updated_at: new Date().toISOString() });
  return true;
}

/**
 * Réservations actives d'un client, de la plus ancienne à la plus récente.
 * @param {object} filter - { phone, name?, fromDate? }
 * @returns {Array}
 */
function findByCustomer(restaurantId, { phone, name, fromDate }) {
  return reservations
    .filter(
      (r) =>
        r.restaurant_id === restaurantId &&
        r.customer_phone === phone &&
        (!name || r.customer_name === name) &&
        (!fromDate || r.date >= fromDate) &&
        ACTIVE.includes(r.status)
    )
    .sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
}

/**
 * Historique non annulé d'un numéro, du plus récent au plus ancien (accueil personnalisé).
 * @returns {Array}
 */
function historyForPhone(restaurantId, phone) {
  return reservations
    .filter((r) => r.restaurant_id === restaurantId && r.customer_phone === phone && r.status !== "cancelled")
    .sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Enregistre le résumé d'un appel terminé et l'affiche dans la console.
 */
function logCall(entry) {
  const row = { ...entry, ended_at: new Date().toISOString() };
  callLogs.push(row);
  console.log(`[STORE] ${row.ended_at} — Appel terminé`, row);
}

/** Vide le stockage (tests). */
function reset() {
  reservations.length = 0;
  callLogs.length = 0;
}

module.exports = {
  countAtSlot,
  insertReservation,
  updateReservation,
  findByCustomer,
  historyForPhone,
  logCall,
  reset,
};
