// Simulateur texte : même prompt, même boucle d'outils et même stockage que l'appel téléphonique,
// sans Twilio, sans STT et sans TTS. Seule ANTHROPIC_API_KEY est nécessaire.
"use strict";

const readline = require("readline");
const config = require("../src/config");
const { buildSystemPrompt, getAgentResponse } = require("../src/agent/llm");

config.assertEnv("simulator");

const today = new Date().toLocaleDateString("fr-FR", {
  weekday: "long",
  year: "numeric",
  month: "long",
  day: "numeric",
});
const systemPrompt = `${buildSystemPrompt(config.restaurant)}\nAujourd'hui nous sommes le ${today}.`;

const history = [];
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

console.log(`Appel simulé vers ${config.restaurant.name}. Tapez votre réplique, ou "quit" pour raccrocher.\n`);
console.log(`Agent : ${config.restaurant.name}, bonjour !\n`);

async function turn(line) {
  const text = line.trim();
  if (!text) return rl.prompt();
  if (text === "quit") return rl.close();

  history.push({ role: "user", content: text });
  process.stdout.write("Agent : ");
  const result = await getAgentResponse(history, (chunk) => process.stdout.write(chunk), systemPrompt);
  process.stdout.write("\n\n");
  history.push({ role: "assistant", content: result.text || "…" });

  if (result.transferRequested) {
    console.log(`[transfert vers un humain : ${config.transferPhoneNumber || "numéro non configuré"}]`);
    return rl.close();
  }
  if (result.endCallRequested) {
    console.log("[l'agent a raccroché]");
    return rl.close();
  }
  rl.prompt();
}

rl.setPrompt("Vous : ");
rl.prompt();
rl.on("line", (line) => {
  rl.pause();
  turn(line)
    .catch((err) => {
      console.error(`\n[erreur] ${err.message}`);
      rl.prompt();
    })
    .finally(() => rl.resume());
});
