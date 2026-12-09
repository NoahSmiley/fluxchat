// Notes to yourself in the scenario simulator (simulator.ts, NOTES_WEIGHTS): the extended runs, with
// Alice writing notes from her computers (alone and while a rotation, a removal, a restore or a
// thief's write lands) and the server storing notes of its own making as hers. Over every step:
// every computer of hers that read a note goes on reading it (no history lost after rotations,
// removals, start overs, reinstalls, restores), no key outside her account opens one (the server
// never reads them), a removed computer reads none written after, and none the server made is shown
// with its own key or a key known replaced; after the quiet period, a note from each of her
// computers reads on all. SIM_RUNS, SIM_STEPS and SIM_SEED run more (the report's runs: 1000 x 30).
import { describe, expect, it } from "vitest";
import { generate, NOTES_WEIGHTS, outcome } from "./simulator.js";

const RUNS = Number(process.env.SIM_RUNS ?? 40);
const STEPS = Number(process.env.SIM_STEPS ?? 30);
const FIRST = Number(process.env.SIM_SEED ?? 1);

describe("scenario simulator, notes to yourself", () => {
  it(`holds every invariant over ${RUNS} sequences of ${STEPS} steps with notes`, async () => {
    const failures: string[] = [];
    for (let seed = FIRST; seed < FIRST + RUNS && failures.length < 5; seed++) {
      const violation = await outcome(generate(seed, STEPS, NOTES_WEIGHTS), { extended: true, notes: true });
      if (violation) failures.push(`seed ${seed}: ${violation.message}`);
    }
    expect(failures).toEqual([]);
  }, RUNS * 30_000);
});
