/**
 * Sequence simulator engine: runs the model the page bridge reads from the canvas
 * (simulatorModel). No DOM, no example-specific behaviour.
 *
 * How it runs, like the device as far as it's known:
 * - startup runs once; each continuous block then runs every cycle at its own rate;
 * - variables keep their values between cycles;
 * - outputs keep their last value until something writes them again (an output a branch forgets
 *   to command is shown as held, not reset);
 * - hardware numbers are stored 0-based (Relay 1 is 0), as on the canvas.
 * Anything it can't model is counted and reported, never guessed.
 *
 * PI controllers follow the Connect Module's own PI code (pid_controller.c, called through
 * ConnModInt_pidControllerProcess; see piStep). The controller runs every call, as on the device; MAN is a
 * simulator-only override of the value the sequence receives.
 */

const MAX_LOOP = 1000;
const MAX_DEPTH = 20;

const isConst = (a) => a && (a.op === 'number' || a.op === 'text' || a.op === 'boolean');
const num = (v) => {
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
export const fmt = (v) => {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v !== 'number') return String(v);
  if (!Number.isFinite(v)) return '0';
  return String(Math.round(v * 100) / 100);
};

// Slider range for an input, from what the canvas says about it. Every input also takes a typed value.
const QUANTITIES = [
  [/occupan/, { min: 0, max: 1, step: 1, unit: '', start: 0, toggle: true }],
  [/co2/, { min: 0, max: 2000, step: 10, unit: 'ppm', start: 400 }],
  [/humid/, { min: 0, max: 100, step: 1, unit: '%RH', start: 45 }],
  [/temp/, { min: 40, max: 100, step: 0.5, unit: '°F', start: 72 }],
];
const GENERIC = { min: 0, max: 100, step: 1, unit: '', start: 0 };
const quantity = (text) => QUANTITIES.find(([re]) => re.test(text.toLowerCase()))?.[1];

function inputRange(model, inp, key) {
  if (inp.kind === 'ui') {
    // Read through a sensor-type conversion: the fader is the converted reading.
    if (inp.as) return quantity(inp.as) || { ...GENERIC, note: `as ${inp.as}` };
    // A raw reading: its range comes from the input's configured mode, never from its name.
    const mode = (model.uiModes?.[key.split(':')[1]] || '').toLowerCase();
    if (/thermistor|resist/.test(mode)) return { min: 0, max: 25000, step: 10, unit: 'Ω', start: 10000 };
    if (/4.?20|ma\b|current/.test(mode)) return { min: 4, max: 20, step: 0.1, unit: 'mA', start: 4 };
    if (/digital|dry|contact|binary/.test(mode)) return { min: 0, max: 1, step: 1, unit: '', start: 0, toggle: true };
    return { min: 0, max: 10, step: 0.01, unit: 'V', start: 0 };
  }
  if (inp.kind === 'sensor' || inp.kind === 'por') return quantity(inp.sensorText || '') || GENERIC;
  if (inp.kind === 'pi') return { min: 0, max: 100, step: 1, unit: '%', start: 0, note: 'MAN: this value goes to the sequence' };
  return GENERIC;
}

const OUT_ORDER = ['relay', 'ao', 'model-point', 'modbus', 'bacnet', 'hs', 'ui-modbus'];

export const PI_NOTE = 'PI loops follow the Connect Module\'s PI code (pid_controller.c): error = setpoint − process variable, '
  + 'clamped to the error range; output = Kp × error % + integral; the integral stays within ± Ki × 100 and resets when the error changes sign. '
  + 'The block\'s output is limited to 0–100 % (as understood; the C code shown doesn\'t limit it), and the trace shows the raw value when the limit applies. Timing follows the simulated run rate.';

/**
 * One call of the Connect Module's PI controller, as in firmware pid_controller.c
 * (PIDController_process) called through ConnModInt_pidControllerProcess on every run of the block:
 * - dt = time since the last call ÷ sample time (0 on the first call: the controller is set up then);
 * - error = setpoint − process variable, clamped to ± error limit, then made a percent of it;
 * - integral += error % × Ki × dt ÷ (integration time × 1000 ÷ sample time, whole-number division),
 *   kept within ± Ki × 100, and reset to 0 when the error changes sign (that build option is on);
 * - output = Kp × error % + integral. The derivative term is built in but the block has no Kd, so it adds 0.
 * The value is returned as it is: no 0–100 % limit in this code.
 * Bad settings give 0 as on the controller (negative error limit, sample time or integration time 0).
 */
export function piStep(state, { pv, sp, kp, ki, range, ti, sample }, elapsedMs) {
  const sampleMs = Math.trunc(sample);
  const tiSec = Math.trunc(ti);
  if (range < 0 || sampleMs <= 0 || tiSec === 0) return { ...state, out: 0, p: 0, invalid: true };
  const dt = elapsedMs / sampleMs;
  let error = sp - pv;
  if (error > range) error = range;
  else if (error < -range) error = -range;
  error = (error / range) * 100; // an error limit of 0 gives NaN, as 0 ÷ 0 does in C
  const tiNorm = Math.trunc((tiSec * 1000) / sampleMs); // integer maths in C
  let i = (state.i || 0) + (error * ki * dt) / tiNorm;
  const limit = ki * 100;
  if (i > limit) i = limit;
  else if (i < -limit) i = -limit;
  if (error * (state.lastError || 0) < 0) i = 0; // error changed sign
  const p = kp * error;
  return { i, out: p + i, p, errPct: error, lastError: error, dt, tiNorm };
}

export function createEngine(model) {
  const inputs = new Map();   // key -> { key, kind, label, range, value }
  const outputs = new Map();  // key -> { key, kind, label, value, cycle }
  const vars = new Map();
  const unsupported = new Map(); // block type -> label
  const notes = new Set();
  const names = new Map();      // input key -> the name the sequence gives it (home screen line or variable)
  const loops = new Map();      // PI controller number -> { key, ch, auto, i, out, lastError, last, … }
  let trace = [];
  let cycle = 0;
  let clock = 0;                // simulated seconds since startup
  let depth = 0;

  // ---------------------------------------------------------------- keys and labels

  function inputKey(a, ch) {
    switch (a.kind) {
      case 'ui': return `ui:${ch}${a.as ? `:${a.as}` : ''}`;
      case 'sensor': case 'por': return `${a.kind}:${ch}:${num(val(a.sensor))}`;
      case 'modbus': return `modbus:${num(val(a.reg))}:${ch}`;
      case 'model-point': return `mp:${a.point}`;
      case 'bacnet': return `bacnet:${a.obj}:${ch}`;
      default: return `${a.kind}:${ch}`;
    }
  }
  function inputLabel(a, ch) {
    if (isConst(a.ch) || a.ch == null) return a.label;
    const names = { ui: 'UI', sensor: 'Sensor bus', por: 'POR bus', pi: 'PI', 'ui-mapping': 'UI mapping' };
    return a.kind === 'ui' || a.kind === 'pi' || a.kind === 'sensor' || a.kind === 'por' ? `${names[a.kind]} ${num(ch) + 1}` : `${a.label} (${ch})`;
  }
  function outKey(s, ch) {
    switch (s.kind) {
      case 'model-point': return `mp:${s.point}`;
      case 'modbus': return `modbus:${num(val(s.reg))}:${ch}`;
      case 'bacnet': return `bacnet:${s.obj}:${ch}`;
      default: return `${s.kind}:${ch}`;
    }
  }
  function outLabel(s, ch) {
    switch (s.kind) {
      case 'relay': return `Relay ${num(ch) + 1}`;
      case 'ao': return `AO ${num(ch) + 1}`;
      case 'hs': return `Home screen ${ch}${model.screens?.[ch] ? ` · ${model.screens[ch]}` : ''}`;
      case 'ui-modbus': return `UI ${num(ch) + 1} Modbus register`;
      case 'modbus': case 'bacnet': return isConst(s.ch) ? s.label : `${s.label} (${ch})`;
      default: return s.label || s.kind;
    }
  }

  function ensureInput(a, ch) {
    const key = inputKey(a, ch);
    if (!inputs.has(key)) {
      const sensorText = a.sensor?.text || '';
      const range = inputRange(model, { ...a, sensorText }, key);
      // Actuator feedback (a universal input read as a standard "… Feedback" sensor type: valve, damper,
      // VFD) has nothing real behind it in the simulator, so it's hidden and held at its start value.
      const feedback = a.kind === 'ui' && /\bfeedback\b/i.test(a.as || '');
      inputs.set(key, { key, kind: a.kind, label: inputLabel(a, ch), name: names.get(key) || '', range, value: range.start, as: a.as || '', feedback });
    }
    return inputs.get(key);
  }
  function ensureOutput(s, ch) {
    const key = outKey(s, ch);
    if (!outputs.has(key)) outputs.set(key, { key, kind: s.kind, label: outLabel(s, ch), value: s.kind === 'relay' ? false : 0, cycle: -1 });
    return outputs.get(key);
  }

  // ---------------------------------------------------------------- PI loops

  const piInput = (a, ch) => ({ op: 'input', kind: 'pi', ch: a.ch, label: a.label });

  function ensureLoop(a, ch) {
    const inp = ensureInput(piInput(a, ch), ch);
    if (!loops.has(inp.key)) {
      loops.set(inp.key, { key: inp.key, ch, label: inp.label, auto: true, i: 0, out: 0, p: 0, lastError: 0, last: null, invalid: false });
    }
    return loops.get(inp.key);
  }

  function runPi(a) {
    const ch = a.ch ? num(val(a.ch)) : '';
    const loop = ensureLoop(a, ch);
    const inp = inputs.get(loop.key);
    const args = { pv: num(val(a.pv)), sp: num(val(a.sp)), kp: num(val(a.kp)), ki: num(val(a.ki)), range: num(val(a.range)), ti: num(val(a.ti)), sample: num(val(a.sample)) };
    if (typeof ch === 'number' && (ch < 0 || ch > 7)) notes.add(`${loop.label}: controller number out of range; the controller returns 0.`);
    // The controller runs on every call, in AUTO and MAN alike, as the block does on the device.
    // The first call sets it up, so its time step is 0.
    const elapsedMs = loop.last == null ? 0 : (clock - loop.last) * 1000;
    loop.ranCycle = cycle; // lets the view show when a loop's block was skipped in the last run
    const r = piStep(loop, args, elapsedMs);
    if (r.invalid) notes.add(`${loop.label}: error range below 0, or sample or integration time 0: the controller returns 0.`);
    else if (!(args.range > 0)) notes.add(`${loop.label}: error range is 0, so the controller's maths divides 0 by 0 and gives no usable output.`);
    else if (r.tiNorm === 0) notes.add(`${loop.label}: integration time is shorter than the sample time, so the controller's integral divides by 0.`);
    // Bad settings return early on the device without moving its clock; otherwise the state moves on
    // exactly as the C code leaves it (a NaN integral stays NaN, as it would there).
    if (r.invalid) Object.assign(loop, { out: 0, p: 0 });
    else Object.assign(loop, { i: r.i, out: r.out, p: r.p, lastError: r.lastError, last: clock, pv: args.pv, sp: args.sp });
    // NaN or Infinity never reaches the sequence: with settings that divide by 0 it gets 0 and the strip says "invalid".
    // Settings that make the maths divide by 0 count as invalid even when a value comes out (a pinned integral).
    loop.invalid = !!r.invalid || !(args.range > 0) || r.tiNorm === 0 || !Number.isFinite(r.out);
    // The block's output is limited to 0–100 % (the user's understanding of the block; the C code shown
    // returns it unlimited). The controller's own state is untouched by the limit.
    const raw = loop.invalid ? 0 : r.out;
    const out = Math.min(Math.max(raw, 0), 100);
    loop.raw = raw;
    loop.limited = out !== raw;
    const bounds = loop.limited ? ` (limited from ${fmt(raw)} %)` : '';
    const calc = loop.invalid ? 'invalid, 0 used' : `${fmt(out)} %${bounds} (P ${fmt(r.p)}, I ${fmt(r.i ?? 0)})`;
    if (!loop.auto) {
      // MAN overrides only what the sequence receives; the controller above kept running.
      trace.push({ kind: 'set', text: `${loop.label}: MAN ${fmt(inp.value)} % to the sequence (controller: ${calc})` });
      return inp.value;
    }
    inp.value = out;
    trace.push({ kind: 'set', text: `${loop.label}: PV ${fmt(args.pv)}, SP ${fmt(args.sp)}${loop.invalid ? '' : `, error ${fmt(r.errPct)} % of range`} → ${calc}` });
    return out;
  }


  // ---------------------------------------------------------------- values

  function skip(type, label) {
    if (!unsupported.has(type)) unsupported.set(type, label || type);
  }

  function val(a) {
    if (!a) return 0;
    switch (a.op) {
      case 'number': case 'boolean': case 'text': return a.value;
      case 'var': return vars.has(a.name) ? vars.get(a.name) : 0;
      case 'input': {
        const ch = a.ch ? num(val(a.ch)) : '';
        return ensureInput(a, ch).value;
      }
      case 'pi': return runPi(a);
      case 'readback': {
        const o = outputs.get(`${a.kind}:${num(val(a.ch))}`);
        return o ? num(o.value) : 0;
      }
      case 'arith': {
        const x = num(val(a.a));
        const y = num(val(a.b));
        switch (a.operator) {
          case 'ADD': return x + y;
          case 'MINUS': return x - y;
          case 'MULTIPLY': return x * y;
          case 'DIVIDE': if (y === 0) { notes.add('Division by zero gave 0 here; check what the device does.'); return 0; } return x / y;
          case 'POWER': return x ** y;
          case 'MODULO': return y === 0 ? 0 : x % y;
          default: skip(`arith ${a.operator}`); return 0;
        }
      }
      case 'compare': {
        let x = val(a.a);
        let y = val(a.b);
        if (typeof x !== 'string' || typeof y !== 'string') { x = num(x); y = num(y); }
        switch (a.operator) {
          case 'EQ': return x === y;
          case 'NEQ': return x !== y;
          case 'LT': return x < y;
          case 'LTE': return x <= y;
          case 'GT': return x > y;
          case 'GTE': return x >= y;
          default: skip(`compare ${a.operator}`); return false;
        }
      }
      case 'logic': return a.operator === 'OR' ? Boolean(val(a.a)) || Boolean(val(a.b)) : Boolean(val(a.a)) && Boolean(val(a.b));
      case 'not': return !val(a.value);
      case 'ternary': return val(a.test) ? val(a.then) : val(a.else);
      case 'single': {
        const x = num(val(a.value));
        const fns = { ROOT: Math.sqrt, ABS: Math.abs, NEG: (n) => -n, LN: Math.log, LOG10: Math.log10, EXP: Math.exp, POW10: (n) => 10 ** n };
        if (fns[a.operator]) return fns[a.operator](x);
        skip(`math ${a.operator}`); return x;
      }
      case 'round': {
        const x = num(val(a.value));
        return a.operator === 'ROUNDUP' ? Math.ceil(x) : a.operator === 'ROUNDDOWN' ? Math.floor(x) : Math.round(x);
      }
      case 'constrain': return Math.min(Math.max(num(val(a.value)), num(val(a.low))), num(val(a.high)));
      case 'scale': {
        const x = num(val(a.value));
        const [i0, i1, o0, o1] = [a.inMin, a.inMax, a.outMin, a.outMax].map((n) => num(val(n)));
        return i1 === i0 ? o0 : o0 + ((x - i0) * (o1 - o0)) / (i1 - i0);
      }
      case 'unsupported': skip(a.type, a.label); return 0;
      default: skip(a.op); return 0;
    }
  }

  // ---------------------------------------------------------------- statements

  function run(list) {
    for (const s of list || []) exec(s);
  }

  function exec(s) {
    switch (s.type) {
      case 'set': {
        const v = val(s.value);
        vars.set(s.name, v);
        trace.push({ kind: 'set', text: `${s.name} = ${fmt(v)}` });
        break;
      }
      case 'change': {
        const v = num(vars.get(s.name)) + num(val(s.value));
        vars.set(s.name, v);
        trace.push({ kind: 'set', text: `${s.name} changed to ${fmt(v)}` });
        break;
      }
      case 'out': {
        const ch = s.ch ? num(val(s.ch)) : '';
        const o = ensureOutput(s, ch);
        let v = val(s.value);
        if (s.kind === 'relay') v = typeof v === 'string' ? /^(on|1|true)$/i.test(v.trim()) : num(v) !== 0;
        else if (typeof v !== 'string') v = num(v);
        o.value = v;
        o.cycle = cycle;
        trace.push({ kind: 'out', text: `${o.label} = ${s.kind === 'relay' ? (v ? 'ON' : 'OFF') : fmt(v)}${s.kind === 'ao' ? ' V' : ''}` });
        break;
      }
      case 'if': {
        let taken = false;
        for (const [i, br] of s.branches.entries()) {
          const ok = Boolean(val(br.test));
          trace.push({ kind: 'if', text: `${i === 0 ? 'If' : 'Else if'} ${br.label || '…'}: ${ok ? 'yes' : 'no'}` });
          if (ok) { run(br.body); taken = true; break; }
        }
        if (!taken && s.else) { trace.push({ kind: 'if', text: 'Else' }); run(s.else); }
        break;
      }
      case 'repeat': {
        const n = Math.max(0, Math.floor(num(val(s.times))));
        for (let i = 0; i < Math.min(n, MAX_LOOP); i++) run(s.body);
        if (n > MAX_LOOP) notes.add(`A repeat loop asked for ${n} passes; the simulator stopped at ${MAX_LOOP}.`);
        break;
      }
      case 'for': {
        const from = num(val(s.from));
        const to = num(val(s.to));
        const by = Math.abs(num(val(s.by))) || 1;
        const up = from <= to;
        let n = 0;
        for (let i = from; up ? i <= to : i >= to; i += up ? by : -by) {
          if (++n > MAX_LOOP) { notes.add(`A count loop ran over ${MAX_LOOP} passes; stopped.`); break; }
          vars.set(s.name, i);
          run(s.body);
        }
        break;
      }
      case 'while': {
        let n = 0;
        while (s.until ? !val(s.test) : Boolean(val(s.test))) {
          if (++n > MAX_LOOP) { notes.add(`A repeat-while loop never ended within ${MAX_LOOP} passes. On the controller this would stall the sequence.`); break; }
          run(s.body);
        }
        break;
      }
      case 'delay':
        trace.push({ kind: 'note', text: `Wait ${fmt(num(val(s.value)))} ms (not timed in the simulator)` });
        notes.add('Delays are noted in the trace but not timed.');
        break;
      case 'call': {
        const fn = model.functions?.[s.name];
        if (!fn) { skip(`call:${s.name}`, `Run ${s.name} (function not found)`); break; }
        if (depth >= MAX_DEPTH) { notes.add(`Function ${s.name} calls itself too deeply; stopped.`); break; }
        // Parameters act as the function's own variables: set for the call, restored afterwards.
        const saved = fn.params.map((p) => [p, vars.has(p), vars.get(p)]);
        const values = fn.params.map((_, i) => val(s.args[i]));
        fn.params.forEach((p, i) => vars.set(p, values[i]));
        trace.push({ kind: 'call', text: `Run ${s.name}${fn.params.length ? ` (${fn.params.map((p, i) => `${p} = ${fmt(values[i])}`).join(', ')})` : ''}` });
        depth++;
        try { run(fn.body); } finally {
          depth--;
          for (const [p, had, v] of saved) { if (had) vars.set(p, v); else vars.delete(p); }
        }
        break;
      }
      case 'unsupported':
        skip(s.blockType, s.label);
        trace.push({ kind: 'skip', text: `Skipped: ${s.label}` });
        break;
      default:
        skip(s.type);
    }
  }

  // ---------------------------------------------------------------- discovery
  // Inputs and outputs with fixed channels are listed before anything runs; ones chosen by a
  // variable (a loop, a function parameter) appear the first time they're used.

  function discover(list) {
    const visitValue = (a) => {
      if (!a || typeof a !== 'object') return;
      if (a.op === 'input' && (a.ch == null || isConst(a.ch)) && (a.sensor == null || isConst(a.sensor)) && (a.reg == null || isConst(a.reg))) {
        ensureInput(a, a.ch ? num(a.ch.value) : '');
      }
      if (a.op === 'pi' && (a.ch == null || isConst(a.ch))) ensureLoop(a, a.ch ? num(a.ch.value) : '');
      for (const v of Object.values(a)) if (v && typeof v === 'object') visitValue(v);
    };
    const visit = (s) => {
      if (!s) return;
      if (s.type === 'out' && (s.ch == null || isConst(s.ch)) && (s.reg == null || isConst(s.reg))) ensureOutput(s, s.ch ? num(s.ch.value) : '');
      for (const [k, v] of Object.entries(s)) {
        if (Array.isArray(v)) v.forEach((x) => (x && x.type ? visit(x) : x?.body ? (visitValue(x.test), x.body.forEach(visit)) : visitValue(x)));
        else if (v && typeof v === 'object' && k !== 'body') visitValue(v);
      }
    };
    list.forEach(visit);
  }
  // ---------------------------------------------------------------- names
  // An input is called what the sequence calls it: the home-screen line that shows it, else the
  // variable it's stored in ("set H2 to UI 1"). Only when that variable holds just this one input.

  function inputsIn(a, out = []) {
    if (!a || typeof a !== 'object') return out;
    if (a.op === 'input') { if ((a.ch == null || isConst(a.ch)) && (a.sensor == null || isConst(a.sensor)) && (a.reg == null || isConst(a.reg))) out.push(inputKey(a, a.ch ? num(a.ch.value) : '')); return out; }
    if (a.op === 'pi') { if (a.ch == null || isConst(a.ch)) out.push(inputKey({ kind: 'pi' }, a.ch ? num(a.ch.value) : '')); return out; }
    for (const v of Object.values(a)) if (v && typeof v === 'object') inputsIn(v, out);
    return out;
  }
  function readsVar(a) {
    if (!a || typeof a !== 'object' || a.op === 'pi') return false;
    if (a.op === 'var') return true;
    return Object.values(a).some((v) => v && typeof v === 'object' && readsVar(v));
  }
  function soleInput(a) {
    const keys = [...new Set(inputsIn(a))];
    return keys.length === 1 && !readsVar(a) ? keys[0] : null;
  }
  function eachStatement(list, fn) {
    for (const s of list || []) {
      fn(s);
      if (s.body) eachStatement(s.body, fn);
      if (s.branches) s.branches.forEach((b) => eachStatement(b.body, fn));
      if (s.else) eachStatement(s.else, fn);
    }
  }
  function nameInputs() {
    const all = [model.startup, ...(model.continuous || []).map((c) => c.body), ...Object.values(model.functions || {}).map((f) => f.body)];
    const fromVar = new Map();   // variable -> input key
    const byVar = new Map();     // input key -> variable name
    const byScreen = new Map();  // input key -> home-screen line name
    for (const list of all) eachStatement(list, (s) => {
      if (s.type !== 'set') return;
      const key = soleInput(s.value);
      if (!key) return;
      if (!fromVar.has(s.name)) fromVar.set(s.name, key);
      if (!byVar.has(key)) byVar.set(key, s.name);
    });
    for (const list of all) eachStatement(list, (s) => {
      if (s.type !== 'out' || s.kind !== 'hs' || !isConst(s.ch)) return;
      const screen = model.screens?.[s.ch.value];
      if (!screen) return;
      const key = s.value?.op === 'var' ? fromVar.get(s.value.name) : soleInput(s.value);
      if (key && !byScreen.has(key)) byScreen.set(key, screen);
    });
    for (const [key, name] of byVar) names.set(key, name);
    for (const [key, name] of byScreen) names.set(key, name);
  }
  nameInputs();

  discover(model.startup || []);
  for (const c of model.continuous || []) discover(c.body);
  for (const f of Object.values(model.functions || {})) discover(f.body);

  // ---------------------------------------------------------------- API

  function begin() {
    trace = [];
    notes.delete('Delays are noted in the trace but not timed.');
  }

  if (loops.size) notes.add(PI_NOTE);
  for (const loop of loops.values()) { const n = names.get(loop.key); if (n) loop.name = n; }

  return {
    inputs, outputs, vars, unsupported, notes, loops,
    get clock() { return clock; },
    get trace() { return trace; },
    get cycle() { return cycle; },
    sections: (model.continuous || []).map((c, i) => ({ index: i, title: c.title, rate: Math.max(0.25, num(val(c.rate)) || 1) })),

    /** Clears variables and outputs, then runs startup once. */
    startup() {
      vars.clear();
      for (const o of outputs.values()) { o.value = o.kind === 'relay' ? false : 0; o.cycle = -1; }
      for (const l of loops.values()) Object.assign(l, { i: 0, out: 0, p: 0, lastError: 0, last: null, invalid: false, ranCycle: null });
      cycle = 0;
      clock = 0;
      begin();
      trace.push({ kind: 'head', text: 'On startup' });
      run(model.startup);
    },

    /** One pass of a continuous block (all of them when no index is given). */
    tick(index) {
      cycle++;
      const secs = this.sections;
      // Simulated time moves on by the block's run rate (the fastest one when all run together).
      clock += index == null ? (secs.length ? Math.min(...secs.map((s) => s.rate)) : 1) : secs[index]?.rate || 1;
      begin();
      const list = index == null ? model.continuous || [] : [model.continuous[index]];
      for (const c of list) {
        trace.push({ kind: 'head', text: c.title });
        run(c.body);
      }
    },

    /** PI loop control: auto (the controller's maths) or manual (the input's value). */
    /** True when the loop's block ran in the most recent run (it may sit in a branch that was skipped). */
    loopRanLast(key) { const l = loops.get(key); return !!l && l.ranCycle === cycle; },

    setLoopAuto(key, auto) {
      const l = loops.get(key);
      if (!l) return;
      const inp = inputs.get(key);
      // Into MAN the fader starts at the controller's last output; back in AUTO the sequence gets the
      // controller's running output again (it never stopped, so there's nothing to catch up).
      if (inp && l.auto !== auto) inp.value = l.invalid ? 0 : Math.min(Math.max(l.out, 0), 100);
      l.auto = auto;
    },

    setInput(key, value) {
      const inp = inputs.get(key);
      if (inp) inp.value = num(value);
    },

    /** Outputs in a stable order: relays, analog outputs, then the rest. */
    orderedOutputs() {
      return [...outputs.values()].sort((a, b) => OUT_ORDER.indexOf(a.kind) - OUT_ORDER.indexOf(b.kind) || a.label.localeCompare(b.label, undefined, { numeric: true }));
    },
  };
}
