"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/services/store");
const { executeTool, normalizePhone, lookupReturningCustomer } = require("../src/agent/tools");

beforeEach(() => store.reset());

test("normalizePhone accepte les chiffres, l'E.164 et le français dicté", () => {
  assert.equal(normalizePhone("06 12 34 56 78"), "+33612345678");
  assert.equal(normalizePhone("+33612345678"), "+33612345678");
  assert.equal(normalizePhone("zéro six douze trente-quatre cinquante-six soixante-dix-huit"), "+33612345678");
  assert.equal(normalizePhone("zéro six zéro zéro zéro zéro zéro zéro zéro un"), "+33600000001");
  assert.equal(normalizePhone("quatre-vingt-dix-neuf"), null);
});

test("check_availability refuse un créneau plein et propose des alternatives", async () => {
  const booking = { date: "2030-05-10", time: "20:00", guests: 2, name: "Martin", phone: "0612345678" };
  for (let i = 0; i < 3; i++) await executeTool("create_reservation", booking);

  const res = await executeTool("check_availability", { date: "2030-05-10", time: "20:00", guests: 2 });
  assert.equal(res.available, false);
  assert.deepEqual(
    res.alternatives.map((a) => a.time),
    ["19:00", "19:30", "20:30", "21:00"]
  );
  assert.ok(res.alternatives.every((a) => a.available));
});

test("création, modification et annulation d'une réservation", async () => {
  const created = await executeTool("create_reservation", {
    date: "2030-05-10",
    time: "19:30",
    guests: 4,
    name: "Durand",
    phone: "zéro six douze trente-quatre cinquante-six soixante-dix-huit",
  });
  assert.equal(created.success, true);

  const found = await executeTool("get_customer_reservations", { phone: "06 12 34 56 78" });
  assert.equal(found.found, true);
  assert.equal(found.reservations[0].guests, 4);

  const modified = await executeTool("modify_reservation", { reservation_id: created.reservation_id, guests: 5 });
  assert.equal(modified.success, true);

  const cancelled = await executeTool("cancel_reservation", { name: "Durand", phone: "0612345678" });
  assert.equal(cancelled.success, true);

  const after = await executeTool("get_customer_reservations", { phone: "0612345678" });
  assert.equal(after.found, false);
});

test("un numéro illisible bloque la création", async () => {
  const res = await executeTool("create_reservation", {
    date: "2030-05-10",
    time: "19:30",
    guests: 2,
    name: "Petit",
    phone: "six douze",
  });
  assert.equal(res.success, false);
});

test("un client de retour est reconnu par son numéro", async () => {
  await executeTool("create_reservation", { date: "2030-01-05", time: "12:00", guests: 2, name: "Leroy", phone: "0611223344" });
  await executeTool("create_reservation", { date: "2030-02-07", time: "20:00", guests: 3, name: "Leroy", phone: "0611223344" });

  const customer = await lookupReturningCustomer("+33611223344");
  assert.equal(customer.name, "Leroy");
  assert.equal(customer.visit_count, 2);
  assert.equal(customer.last_visit, "2030-02-07");
});
