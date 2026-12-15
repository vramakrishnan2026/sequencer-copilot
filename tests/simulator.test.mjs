import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, piStep } from '../extension/src/simulator/engine.js';

const n = (value) => ({ op: 'number', value });
const v = (name) => ({ op: 'var', name });
const pi = (ch, extra = {}) => ({
  op: 'pi', ch: n(ch), label: `PI ${ch + 1} output`, pv: v('PV'), sp: v('SP'),
  kp: n(0.8), ki: n(0.2), range: n(1), ti: n(180), sample: n(1000), ...extra,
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
  eng.vars.set('PV', pv); eng.vars.set('SP', sp);
  for (let i = 0; i < cycles; i++) { eng.vars.set('PV', pv); eng.vars.set('SP', sp); eng.tick(); }
  return eng.vars.get('Out');
}

test('cooling: output rises when PV is above setpoint', () => {
  const eng = createEngine(model()); eng.startup();
  const out = run(eng, 1, 22.5, 22);
  assert.equal(out, 40); // P = 0.8 × 0.5 × 100, no I on the first sample
});

test('heating: output rises when PV is below setpoint, zero when above', () => {
  const eng = createEngine(model()); eng.startup();
  eng.setLoopAction('pi:0', 'heating');
  assert.equal(run(eng, 1, 22.5, 22), 0);
  assert.ok(run(eng, 1, 21.5, 22) > 0);
});

test('integral builds up while an error is held, and the output stays 0–100', () => {
  const eng = createEngine(model()); eng.startup();
  const first = run(eng, 1, 22.2, 22);
  const later = run(eng, 60, 22.2, 22);
  assert.ok(later > first, `${later} should exceed ${first}`);
  assert.ok(run(eng, 200, 30, 22) <= 100);
  assert.ok(run(eng, 200, 10, 22) >= 0);
});

test('anti-windup: after a long saturation the output leaves 100 % as soon as the error reverses', () => {
  const eng = createEngine(model()); eng.startup();
  run(eng, 600, 30, 22);
  assert.ok(run(eng, 1, 21.5, 22) < 100);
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

test('piStep: an error of one band gives Kp × 100 % from P', () => {
  const r = piStep({ i: 0 }, { pv: 24, sp: 22, kp: 0.5, ki: 0, range: 2, ti: 0, action: 'cooling' }, 1);
  assert.equal(r.out, 50);
});
