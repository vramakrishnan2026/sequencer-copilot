import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, piStep } from '../extension/src/simulator/engine.js';

// The PI loop follows firmware piloop.c (PiLoop_updateOp): whole-number maths, error clamped to
// the error range, integral within 0…Ki × 100, output = (P + I) ÷ 100 rounded half up, floored at 0.

const n = (value) => ({ op: 'number', value });
const v = (name) => ({ op: 'var', name });
const pi = (ch, extra = {}) => ({
  op: 'pi', ch: n(ch), label: `PI ${ch + 1} output`, pv: v('PV'), sp: v('SP'),
  kp: n(50), ki: n(20), range: n(1), ti: n(10), sample: n(1000), ...extra,
});
// set PV, SP; Out = PI; AO1 = Out ÷ 10
const model = (piNode = pi(0)) => ({
  startup: [],
  continuous: [{
    title: 'Every 1 s', rate: n(1),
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
const step = (i, args) => piStep({ i }, { kp: 50, ki: 20, range: 1, ti: 10, action: 'cooling', ...args });

test('piStep: P is error% × Kp, and the first update already adds integral (as the C code does)', () => {
  // error 0.5 of a 1.0 range = 50 %; P = 50 × 50 = 2500; I = 50 × 20 / 10 = 100; (2500 + 100) / 100 = 26
  const r = step(0, { pv: 22.5, sp: 22 });
  assert.equal(r.p, 2500);
  assert.equal(r.i, 100);
  assert.equal(r.out, 26);
});

test('piStep: error is clamped to the error range', () => {
  assert.equal(step(0, { pv: 30, sp: 22 }).errPct, 100);
  assert.equal(step(0, { pv: 10, sp: 22 }).errPct, -100);
});

test('piStep: integral stays between 0 and Ki × 100', () => {
  let i = 0;
  for (let k = 0; k < 500; k++) i = step(i, { pv: 30, sp: 22 }).i;
  assert.equal(i, 2000); // Ki 20 → at most 20 % from I
  for (let k = 0; k < 500; k++) i = step(i, { pv: 10, sp: 22 }).i;
  assert.equal(i, 0); // never negative
});

test('piStep: output is not capped at 100 % (Kp + Ki over 100 can exceed it), and never below 0', () => {
  let r = { i: 0 };
  for (let k = 0; k < 500; k++) r = piStep(r, { pv: 30, sp: 22, kp: 100, ki: 50, range: 1, ti: 10, action: 'cooling' });
  assert.equal(r.out, 150);
  assert.equal(step(0, { pv: 10, sp: 22 }).out, 0);
});

test('piStep: whole-number maths: a small error with a long integration time never builds integral', () => {
  // error 1 % of range, Ki 1, Ti 100: 1 × 1 / 100 = 0 every update
  let r = { i: 0 };
  for (let k = 0; k < 1000; k++) r = piStep(r, { pv: 22.01, sp: 22, kp: 1, ki: 1, range: 1, ti: 100, action: 'cooling' });
  assert.equal(r.i, 0);
});

test('piStep: rounds half up when dividing by 100', () => {
  // error 1 % of range, Kp 50: P = 50 → (50 + 0) / 100 = 0.5 → 1
  assert.equal(piStep({ i: 0 }, { pv: 22.01, sp: 22, kp: 50, ki: 0, range: 1, ti: 10, action: 'cooling' }).out, 1);
  // Kp 49: 49 → 0
  assert.equal(piStep({ i: 0 }, { pv: 22.01, sp: 22, kp: 49, ki: 0, range: 1, ti: 10, action: 'cooling' }).out, 0);
});

test('cooling: output rises when PV is above setpoint', () => {
  const eng = createEngine(model()); eng.startup();
  assert.equal(run(eng, 1, 22.5, 22), 26);
});

test('heating: output rises when PV is below setpoint, zero when above', () => {
  const eng = createEngine(model()); eng.startup();
  eng.setLoopAction('pi:0', 'heating');
  assert.equal(run(eng, 1, 22.5, 22), 0);
  assert.ok(run(eng, 1, 21.5, 22) > 0);
});

test('integral builds up while an error is held', () => {
  const eng = createEngine(model()); eng.startup();
  const first = run(eng, 1, 22.2, 22);
  const later = run(eng, 60, 22.2, 22);
  assert.ok(later > first, `${later} should exceed ${first}`);
});

test('sample time: the loop holds its output between samples', () => {
  const eng = createEngine(model(pi(0, { sample: n(3000) }))); eng.startup();
  const a = run(eng, 1, 22.5, 22);
  const b = run(eng, 1, 25, 22); // one second later: not yet sampled
  assert.equal(b, a);
  const c = run(eng, 2, 25, 22);
  assert.ok(c > a);
});

test('manual: the fader value is used and the model is skipped', () => {
  const eng = createEngine(model()); eng.startup();
  eng.setLoopAuto('pi:0', false);
  eng.setInput('pi:0', 70);
  assert.equal(run(eng, 3, 30, 22), 70);
  assert.equal(eng.outputs.get('ao:0').value, 7);
});

test('a gain that is not a whole number is noted and used the way the C code would', () => {
  const eng = createEngine(model(pi(0, { kp: n(0.8) }))); eng.startup();
  run(eng, 1, 22.5, 22);
  assert.ok([...eng.notes].some((t) => /proportional gain is 0\.8/.test(t)));
});

test('each controller number keeps its own state', () => {
  const m = model();
  m.continuous[0].body.push({ type: 'set', name: 'Out2', value: pi(1, { pv: v('SP'), sp: v('PV') }) });
  const eng = createEngine(m); eng.startup();
  run(eng, 5, 23, 22);
  assert.ok(eng.vars.get('Out') > 0);
  assert.equal(eng.vars.get('Out2'), 0);
});

test('the PI strip is named after the variable it is stored in, as before', () => {
  const eng = createEngine(model());
  assert.equal(eng.inputs.get('pi:0').name, 'Out');
});
