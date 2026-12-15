import { memoryRetryDelay } from './memory.mjs';

// Each unfinished sample has a reserved slot. Additional jobs share spare
// slots with the other samples, subject to the current machine-wide limit.
export class SampleSlots {
  #waiting = new Set();
  #extra = 0;
  #extraLimit = 0;
  #limit = 1;
  #active = 0;
  #byKind = new Map();
  #recovery = new Map();
  #timer;

  constructor(onActivity = () => {}, onMemoryPressure = () => {}) {
    this.onActivity = onActivity;
    this.onMemoryPressure = onMemoryPressure;
  }

  get active() { return this.#active; }
  activeFor(kind) { return this.#byKind.get(kind) || 0; }
  limitFor(kind) { return Math.min(this.#limit, this.#recovery.get(kind)?.limit ?? Infinity); }

  setCapacity(limit, reservedSamples) {
    this.#limit = limit;
    this.#extraLimit = Math.max(0, limit - reservedSamples);
    this.#dispatch();
  }

  forSample() {
    const sample = { active: 0 }, requests = new Map();
    return {
      request: (id, grant, kind) => {
        const request = { sample, grant, kind };
        requests.set(id, request);
        this.#waiting.add(request);
        this.#dispatch();
      },
      release: (id, memoryPressure = false) => {
        const request = requests.get(id);
        if (!requests.delete(id)) return;
        if (!this.#waiting.delete(request)) {
          this.#adjust(request, -1);
          if (memoryPressure) this.#reduce(request);
        }
        this.#dispatch();
      },
      close: () => {
        for (const request of requests.values()) {
          if (!this.#waiting.delete(request)) this.#adjust(request, -1);
        }
        requests.clear();
        this.#dispatch();
      },
    };
  }

  #reduce({ kind, grantedLimit }) {
    const previous = this.limitFor(kind);
    // Failures from peers admitted before this reduction belong to the same round.
    if (grantedLimit !== previous) return;
    const round = (this.#recovery.get(kind)?.round || 0) + 1;
    const limit = Math.max(1, Math.floor(previous / 2)), delay = memoryRetryDelay(round);
    this.#recovery.set(kind, { limit, round, until: Date.now() + delay });
    this.onMemoryPressure({ kind, previous, limit, delay });
  }

  #adjust({ sample, kind }, delta) {
    this.#extra -= Math.max(0, sample.active - 1);
    sample.active += delta;
    this.#extra += Math.max(0, sample.active - 1);
    this.#active += delta;
    this.#byKind.set(kind, this.activeFor(kind) + delta);
    this.onActivity(this.#active);
  }

  #dispatch() {
    clearTimeout(this.#timer);
    let wakeAt = Infinity;
    for (const request of this.#waiting) {
      if (this.#active >= this.#limit) break;
      const limit = this.limitFor(request.kind);
      if (this.activeFor(request.kind) >= limit) continue;
      const until = this.#recovery.get(request.kind)?.until;
      if (until > Date.now()) { wakeAt = Math.min(wakeAt, until); continue; }
      if (this.#extra > this.#extraLimit || (request.sample.active && this.#extra === this.#extraLimit)) continue;
      this.#waiting.delete(request);
      request.grantedLimit = limit;
      this.#adjust(request, 1);
      request.grant();
    }
    if (wakeAt < Infinity) this.#timer = setTimeout(() => this.#dispatch(), wakeAt - Date.now());
  }
}
