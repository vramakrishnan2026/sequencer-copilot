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
  close(run(eng, 1, 22.5, 22), 0); // raw −25 %, limited to 0
  close(eng.loops.get('pi:0').raw, -25);
  close(eng.loops.get('pi:0').i, 0);
});

test('engine: the block output is limited to 0–100 %, the raw value kept for display', () => {
  const eng = createEngine(model(pi(0, { kp: n(2) }))); eng.startup();
  assert.equal(run(eng, 1, 10, 22), 100); // raw 200 %
  close(eng.loops.get('pi:0').raw, 200);
  assert.equal(eng.loops.get('pi:0').limited, true);
  assert.equal(run(eng, 1, 30, 22), 0); // raw negative
  assert.equal(eng.outputs.get('ao:0').value, 0);
  assert.ok(eng.trace.some((t) => /limited from/.test(t.text)));
});

test('manual: the fader value goes to the sequence', () => {
  const eng = createEngine(model()); eng.startup();
  eng.setLoopAuto('pi:0', false);
  eng.setInput('pi:0', 70);
  assert.equal(run(eng, 3, 30, 22), 70);
  assert.equal(eng.outputs.get('ao:0').value, 7);
});

test('manual: the controller keeps running underneath; back in AUTO the output equals continuous AUTO', () => {
  const steps = [[21.5, 22, 20], [21.8, 22, 30], [22.3, 22, 15], [21.2, 22, 25]];
  const auto = createEngine(model()); auto.startup();
  const mixed = createEngine(model()); mixed.startup();
  for (const [k, [pv, sp, cycles]] of steps.entries()) {
    if (k === 1) { mixed.setLoopAuto('pi:0', false); mixed.setInput('pi:0', 80); }
    if (k === 3) mixed.setLoopAuto('pi:0', true);
    run(auto, cycles, pv, sp);
    const got = run(mixed, cycles, pv, sp);
    if (k === 1 || k === 2) assert.equal(got, 80); // MAN: the sequence gets the fader
  }
  close(mixed.vars.get('Out'), auto.vars.get('Out'));
  const a = auto.loops.get('pi:0');
  const m = mixed.loops.get('pi:0');
  close(m.i, a.i);
  close(m.lastError, a.lastError);
  assert.equal(m.last, a.last);
});

test('manual: switching back to AUTO makes no jump in the time step', () => {
  const eng = createEngine(model()); eng.startup();
  run(eng, 10, 21.5, 22);
  eng.setLoopAuto('pi:0', false);
  run(eng, 50, 21.5, 22);
  const before = eng.loops.get('pi:0').last;
  eng.setLoopAuto('pi:0', true);
  run(eng, 1, 21.5, 22);
  assert.equal(eng.loops.get('pi:0').last - before, 1); // one run later, not 51
});

test('bad settings: NaN or Infinity never reach a variable', () => {
  for (const extra of [{ range: n(0) }, { ti: n(1), sample: n(3000) }, { sample: n(0) }]) {
    const eng = createEngine(model(pi(0, extra))); eng.startup();
    for (const [pv, sp] of [[21.5, 22], [22, 22], [23, 22], [21, 22]]) {
      run(eng, 5, pv, sp);
      for (const [name, value] of eng.vars) {
        assert.ok(typeof value !== 'number' || Number.isFinite(value), `${name} = ${value} with ${JSON.stringify(extra)}`);
      }
    }
    assert.ok(Number.isFinite(eng.outputs.get('ao:0').value));
  }
});

test('bad settings: the loop is marked invalid and the sequence gets 0', () => {
  const eng = createEngine(model(pi(0, { range: n(0) }))); eng.startup();
  assert.equal(run(eng, 3, 21.5, 22), 0);
  assert.equal(eng.loops.get('pi:0').invalid, true);
  assert.ok([...eng.notes].some((t) => /error range is 0/.test(t)));
  // integration time shorter than the sample time: 0 even when the error is non-zero
  const e2 = createEngine(model(pi(0, { ti: n(1), sample: n(3000) }))); e2.startup();
  assert.equal(run(e2, 3, 21.5, 22), 0);
  assert.equal(e2.loops.get('pi:0').invalid, true);
  assert.ok([...e2.notes].some((t) => /shorter than the sample time/.test(t)));
});

test('each controller number keeps its own state', () => {
  const m = model();
  m.continuous[0].body.push({ type: 'set', name: 'Out2', value: pi(1, { pv: v('SP'), sp: v('PV') }) });
  const eng = createEngine(m); eng.startup();
  run(eng, 5, 21, 22);
  assert.ok(eng.vars.get('Out') > 0);
  assert.equal(eng.vars.get('Out2'), 0);
  assert.ok(eng.loops.get('pi:1').raw < 0);
});

test('the PI strip is named after the variable it is stored in, as before', () => {
  const eng = createEngine(model());
  assert.equal(eng.inputs.get('pi:0').name, 'Out');
});

test('actuator feedback inputs are marked feedback (hidden in the view) and held at their start value', () => {
  const m = model();
  m.continuous[0].body.push(
    { type: 'set', name: 'ValveFeedbackPct', value: { op: 'input', kind: 'ui', ch: n(4), as: 'Cooling Valve Position Feedback', label: 'UI 5 as Cooling Valve Position Feedback' } },
    { type: 'set', name: 'RA', value: { op: 'input', kind: 'ui', ch: n(1), as: 'Return Air Temperature', label: 'UI 2 as Return Air Temperature' } },
  );
  const eng = createEngine(m); eng.startup();
  run(eng, 3, 21.5, 22);
  const fb = [...eng.inputs.values()].filter((i) => i.feedback);
  assert.equal(fb.length, 1);
  assert.equal(fb[0].name, 'ValveFeedbackPct');
  assert.equal(eng.vars.get('ValveFeedbackPct'), fb[0].value);
  assert.ok(![...eng.inputs.values()].find((i) => i.as === 'Return Air Temperature').feedback);
});

test('a PI block in a branch that was skipped is reported as not run last cycle', () => {
  const m = model();
  // PI 2 only runs while Stage = 1
  m.continuous[0].body.push({ type: 'if', branches: [{ test: { op: 'compare', operator: 'EQ', a: v('Stage'), b: n(1) }, body: [{ type: 'set', name: 'Out2', value: pi(1) }] }] });
  const eng = createEngine(m); eng.startup();
  eng.vars.set('Stage', 1); run(eng, 1, 21.5, 22);
  assert.equal(eng.loopRanLast('pi:1'), true);
  assert.equal(eng.loopRanLast('pi:0'), true);
  eng.vars.set('Stage', 0); eng.vars.set('PV', 21.5); eng.vars.set('SP', 22); eng.tick();
  assert.equal(eng.loopRanLast('pi:1'), false);
  assert.equal(eng.loopRanLast('pi:0'), true);
});
