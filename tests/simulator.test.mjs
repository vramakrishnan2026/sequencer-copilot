import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, piStep } from '../extension/src/simulator/engine.js';

// The PI loop follows the Connect Module's pid_controller.c (PIDController_process), called through
// ConnModInt_pidControllerProcess on every run: error = SP − PV clamped to the error limit, as a %;
// integral += error % × Ki × dt ÷ (Ti × 1000 ÷ sample, integer); integral within ± Ki × 100, reset on a
// sign change; output = Kp × error % + integral, returned without a 0–100 limit.

const n = (value) => ({ op: 'number', value });
const v = (name) => ({ op: 'var', name });
// The working loop from the block guide: Kp 0.5, Ki 0.5, error range 1, integration time 180 s, sample 3000 ms.
const pi = (ch, extra = {}) => ({
  op: 'pi', ch: n(ch), label: `PI ${ch + 1} output`, pv: v('PV'), sp: v('SP'),
  kp: n(0.5), ki: n(0.5), range: n(1), ti: n(180), sample: n(3000), ...extra,
});
const model = (piNode = pi(0), rate = 1) => ({
  startup: [],
  continuous: [{
    title: `Every ${rate} s`, rate: n(rate),
    body: [
      { type: 'set', name: 'Out', value: piNode },
      { type: 'out', kind: 'ao', ch: n(0), value: { op: 'arith', operator: 'DIVIDE', a: v('Out'), b: n(10) } },
    ],
  }],
  screens: {},
});
function run(eng, cycles, pv, sp) {
  for (let i = 0; i < cycles; i++) { eng.vars.set('PV', pv); eng.vars.set('SP', sp); eng.tick(); }
  return eng.vars.get('Out');
}
const args = (extra) => ({ kp: 0.5, ki: 0.5, range: 1, ti: 180, sample: 3000, ...extra });
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, msg || `${a} ≠ ${b}`);

test('piStep: error is setpoint − process variable, so the output rises when PV is below SP', () => {
  close(piStep({ i: 0 }, args({ pv: 21.5, sp: 22 }), 0).out, 25); // 0.5 × 50 %
  close(piStep({ i: 0 }, args({ pv: 22.5, sp: 22 }), 0).out, -25); // and goes negative above SP
});

test('piStep: first call has no time step, so no integral', () => {
  const r = piStep({ i: 0 }, args({ pv: 21.5, sp: 22 }), 0);
  close(r.i, 0);
});

test('piStep: integral per call = error % × Ki × dt ÷ (Ti × 1000 ÷ sample)', () => {
  // dt = 3000/3000 = 1; Ti norm = 180000/3000 = 60; 50 × 0.5 × 1 / 60
  const r = piStep({ i: 0, lastError: 50 }, args({ pv: 21.5, sp: 22 }), 3000);
  close(r.i, (50 * 0.5) / 60);
  // a late call (4.5 s) counts 1.5 sample times
  close(piStep({ i: 0, lastError: 50 }, args({ pv: 21.5, sp: 22 }), 4500).i, (50 * 0.5 * 1.5) / 60);
});

test('piStep: Ti × 1000 ÷ sample is whole-number division, as in the C code', () => {
  // 10 s / 3000 ms = 3.33 → 3
  assert.equal(piStep({ i: 0 }, args({ pv: 21.5, sp: 22, ti: 10 }), 3000).tiNorm, 3);
});

test('piStep: error clamped to the error range; integral kept within ± Ki × 100', () => {
  let s = { i: 0, lastError: 0 };
  for (let k = 0; k < 10000; k++) s = piStep(s, args({ pv: 10, sp: 22 }), 3000);
  close(s.errPct, 100);
  close(s.i, 50);
  close(s.out, 100); // 0.5 × 100 + 50
});

test('piStep: integral resets to 0 when the error changes sign', () => {
  const s = { i: 30, lastError: 40 };
  close(piStep(s, args({ pv: 22.5, sp: 22 }), 3000).i, 0);
});

test('piStep: output is returned without a 0–100 limit', () => {
  const r = piStep({ i: 0 }, args({ pv: 10, sp: 22, kp: 2 }), 0);
  close(r.out, 200);
});

test('piStep: bad settings give 0, as on the controller', () => {
  assert.equal(piStep({ i: 0 }, args({ pv: 21, sp: 22, sample: 0 }), 0).out, 0);
  assert.equal(piStep({ i: 0 }, args({ pv: 21, sp: 22, ti: 0 }), 0).out, 0);
  assert.equal(piStep({ i: 0 }, args({ pv: 21, sp: 22, range: -1 }), 0).out, 0);
});

test('engine: runs on every call, with dt from the run rate', () => {
  const eng = createEngine(model(pi(0), 1)); eng.startup();
  const first = run(eng, 1, 21.5, 22);
  close(first, 25);
  const later = run(eng, 60, 21.5, 22);
  assert.ok(later > first, `${later} should exceed ${first}`);
  // 60 more calls 1 s apart, sample 3 s: integral = 60 × 50 × 0.5 × (1/3) / 60
  close(later, 25 + (60 * 50 * 0.5 * (1 / 3)) / 60);
});

test('engine: a sign change resets the integral', () => {
  const eng = createEngine(model()); eng.startup();
  run(eng, 100, 21.5, 22);
  close(run(eng, 1, 22.5, 22), -25);
});

test('manual: the fader value is used and the controller is skipped', () => {
  const eng = createEngine(model()); eng.startup();
  eng.setLoopAuto('pi:0', false);
  eng.setInput('pi:0', 70);
  assert.equal(run(eng, 3, 30, 22), 70);
  assert.equal(eng.outputs.get('ao:0').value, 7);
});

test('each controller number keeps its own state', () => {
  const m = model();
  m.continuous[0].body.push({ type: 'set', name: 'Out2', value: pi(1, { pv: v('SP'), sp: v('PV') }) });
  const eng = createEngine(m); eng.startup();
  run(eng, 5, 21, 22);
  assert.ok(eng.vars.get('Out') > 0);
  assert.ok(eng.vars.get('Out2') < 0);
});

test('the PI strip is named after the variable it is stored in, as before', () => {
  const eng = createEngine(model());
  assert.equal(eng.inputs.get('pi:0').name, 'Out');
});
