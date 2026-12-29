import assert from "node:assert/strict";
import { test } from "node:test";
import { autoWorkerCeiling, desiredWorkers, effectiveSwarmScouts } from "../src/domains/tasks/worker-scale.ts";

test("elastic worker count matches eligible queue demand one-to-one above the floor", () => {
  assert.equal(desiredWorkers({ base: 5, demand: 0 }), 5);
  assert.equal(desiredWorkers({ base: 5, demand: 10 }), 10);
  assert.equal(desiredWorkers({ base: 5, demand: 11 }), 11);
  assert.equal(desiredWorkers({ base: 5, demand: 37 }), 37);
  assert.equal(desiredWorkers({ base: 5, demand: 1000 }), 128);
  assert.equal(desiredWorkers({ base: 1, demand: 7 }), 7);
  assert.equal(desiredWorkers({ base: 20, demand: 1000 }), 128);
  assert.equal(desiredWorkers({ base: 5, demand: 37, intentsPerWorker: 2 }), 19);
  assert.equal(desiredWorkers({ base: 5, demand: -3 }), 5);
  assert.equal(autoWorkerCeiling(5), 128);
  assert.equal(autoWorkerCeiling(20), 128);
  assert.equal(autoWorkerCeiling(5, 10), 10);
});

test("swarm scout total floats above its configured floor with queue demand", () => {
  assert.equal(effectiveSwarmScouts(6, 0), 6);
  assert.equal(effectiveSwarmScouts(6, 12), 12);
  assert.equal(effectiveSwarmScouts(6, 13), 13);
  assert.equal(effectiveSwarmScouts(6, 40), 40);
  assert.equal(effectiveSwarmScouts(6, 5000), 128);
  assert.equal(effectiveSwarmScouts(20, 5000), 128);
});
