import { test } from "node:test";
import assert from "node:assert/strict";

import { makeGate } from "../src/gate.js";

const later = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

test("gate: a few run, a few wait, one client never holds every place", async () => {
  const gate = makeGate({ running: 2, waiting: 2, perClient: 2 });
  const hold = later();
  const a1 = gate.run("a", () => hold.p);
  const a2 = gate.run("a", () => hold.p);
  // Client a holds its share: refused at once, nothing run.
  assert.equal(await gate.run("a", async () => 1), null);
  // Others still get in line.
  const b = gate.run("b", async () => "b");
  const c = gate.run("c", async () => "c");
  assert.deepEqual(gate.stats(), { running: 2, waiting: 2 });
  // Line full.
  assert.equal(await gate.run("d", async () => 1), null);
  hold.open();
  await Promise.all([a1, a2]);
  assert.deepEqual(await b, { value: "b" });
  assert.deepEqual(await c, { value: "c" });
  assert.deepEqual(gate.stats(), { running: 0, waiting: 0 });
});

test("gate: a freed place goes to the one waiting, never to a newcomer as well", async () => {
  const gate = makeGate({ running: 1, waiting: 1, perClient: 5 });
  let peak = 0;
  let now = 0;
  const work = async () => {
    now++;
    peak = Math.max(peak, now);
    await new Promise((r) => setTimeout(r, 5));
    now--;
  };
  const first = gate.run("a", work);
  const second = gate.run("b", work);
  await first;
  // Arrives right after the place was handed to the waiting request.
  const third = gate.run("c", work);
  await Promise.all([second, third]);
  assert.equal(peak, 1);
});

test("gate: an error frees the place", async () => {
  const gate = makeGate({ running: 1, waiting: 0, perClient: 1 });
  await assert.rejects(gate.run("a", async () => {
    throw new Error("x");
  }));
  assert.deepEqual(await gate.run("a", async () => 2), { value: 2 });
});
