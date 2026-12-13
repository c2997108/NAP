// Each unfinished sample has a reserved slot. Additional jobs share spare
// slots with the other samples, subject to the current machine-wide limit.
export class SampleSlots {
  #waiting = new Set();
  #extra = 0;
  #extraLimit = 0;
  #limit = 1;
  #active = 0;
  #byKind = new Map();

  constructor(onActivity = () => {}) {
    this.onActivity = onActivity;
  }

  get active() { return this.#active; }
  activeFor(kind) { return this.#byKind.get(kind) || 0; }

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
      release: id => {
        const request = requests.get(id);
        if (!requests.delete(id)) return;
        if (!this.#waiting.delete(request)) this.#adjust(request, -1);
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

  #adjust({ sample, kind }, delta) {
    this.#extra -= Math.max(0, sample.active - 1);
    sample.active += delta;
    this.#extra += Math.max(0, sample.active - 1);
    this.#active += delta;
    this.#byKind.set(kind, this.activeFor(kind) + delta);
    this.onActivity(this.#active);
  }

  #dispatch() {
    for (const request of this.#waiting) {
      if (this.#active >= this.#limit) break;
      if (this.#extra > this.#extraLimit || (request.sample.active && this.#extra === this.#extraLimit)) continue;
      this.#waiting.delete(request);
      this.#adjust(request, 1);
      request.grant();
    }
  }
}
