// Charge la config du restaurant depuis restaurants/{RESTAURANT_ID}.json
// Utilisé au démarrage pour injecter les infos dans le system prompt
"use strict";

const fs   = require("fs");
const path = require("path");

// Cache en mémoire — évite de relire le fichier à chaque appel
const cache = {};

/**
 * Charge et valide la configuration d'un restaurant depuis son fichier JSON.
 * Le résultat est mis en cache pour toute la durée de vie du processus.
 *
 * @param {string} restaurantId - Correspond au nom du fichier : restaurants/{id}.json
 * @returns {object} Config du restaurant
 * @throws {Error} Si le fichier est absent, illisible ou invalide
 */
function loadRestaurantConfig(restaurantId) {
  if (cache[restaurantId]) return cache[restaurantId];

  const filePath = path.join(process.cwd(), "restaurants", `${restaurantId}.json`);

  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    throw new Error(
      `Config restaurant introuvable : restaurants/${restaurantId}.json\n` +
        `Vérifiez que le fichier existe et que RESTAURANT_ID=${restaurantId} est correct dans .env`
    );
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(
      `Config restaurant invalide : vérifier le JSON de restaurants/${restaurantId}.json`
    );
  }

  // Validation des champs obligatoires
  const REQUIRED = ["id", "name", "address", "hours"];
  for (const field of REQUIRED) {
    if (!config[field]) {
      throw new Error(
        `Champ obligatoire manquant dans restaurants/${restaurantId}.json : "${field}"`
      );
    }
  }

  cache[restaurantId] = config;
  return config;
}

module.exports = { loadRestaurantConfig };
