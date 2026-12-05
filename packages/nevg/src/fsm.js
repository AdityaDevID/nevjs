import { Emitter } from './emitter.js';

export class StateMachine extends Emitter {
  constructor(states = {}, initial, context = null) {
    super();
    this.states = states;
    this.context = context;
    this.current = null;
    this.previous = null;
    this.time = 0;
    this.history = [];
    if (initial) this.go(initial);
  }

  is(name) {
    return this.current === name;
  }

  go(name, ...args) {
    const next = this.states[name];
    if (!next) throw new Error(`[nevg] Unknown state "${name}"`);
    if (name === this.current) return false;
    if (next.can && next.can.call(this.context, this.current, ...args) === false) return false;
    const from = this.current;
    if (from) this.states[from].exit?.call(this.context, name, ...args);
    this.previous = from;
    this.current = name;
    this.time = 0;
    this.history.push(name);
    if (this.history.length > 20) this.history.shift();
    // Emit 'change' BEFORE enter(): if enter() itself transitions (a common
    // redirect-on-enter pattern), listeners must hear about this transition
    // first — otherwise events arrive out of order and the last one names a
    // state the machine has already left.
    this.emit('change', name, from);
    next.enter?.call(this.context, from, ...args);
    return true;
  }

  back() {
    return this.previous ? this.go(this.previous) : false;
  }

  update(dt) {
    if (!this.current) return;
    this.time += dt;
    this.states[this.current].update?.call(this.context, dt, this.time);
  }
}

export class Timer extends Emitter {
  // One-shot or looping timer driven by update(dt) — call it from a scene's
  // update(). Emits 'complete' when the duration elapses (every cycle when
  // looping) and 'tick' with the remaining seconds on every update.
  constructor(duration = 1, { loop = false, autostart = true } = {}) {
    super();
    this.duration = Math.max(0, duration);
    this.loop = !!loop;
    this.elapsed = 0;
    this.running = !!autostart;
    this.done = false;
  }

  get left() {
    return Math.max(0, this.duration - this.elapsed);
  }

  get progress() {
    return this.duration ? Math.min(1, this.elapsed / this.duration) : 1;
  }

  start() {
    this.running = true;
    return this;
  }

  pause() {
    this.running = false;
    return this;
  }

  reset() {
    this.elapsed = 0;
    this.done = false;
    return this;
  }

  restart() {
    return this.reset().start();
  }

  update(dt) {
    if (!this.running || this.done || !(dt > 0)) return this;
    this.elapsed += dt;
    this.emit('tick', this.left);
    while (this.elapsed >= this.duration) {
      if (this.duration <= 0) {
        this.done = true;
        this.emit('complete');
        break;
      }
      this.elapsed -= this.duration;
      this.emit('complete');
      if (!this.loop) {
        this.elapsed = this.duration;
        this.done = true;
        break;
      }
    }
    return this;
  }
}

export class Cooldown {
  constructor(duration = 1, { ready = true } = {}) {
    this.duration = duration;
    this.left = ready ? 0 : duration;
  }
  get ready() {
    return this.left <= 0;
  }
  get progress() {
    return this.duration ? 1 - Math.max(0, this.left) / this.duration : 1;
  }
  update(dt) {
    if (this.left > 0) this.left = Math.max(0, this.left - dt);
    return this;
  }
  use() {
    if (!this.ready) return false;
    this.left = this.duration;
    return true;
  }
  reset() {
    this.left = 0;
  }
}
