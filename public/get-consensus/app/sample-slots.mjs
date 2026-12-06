// Each unfinished sample has a reserved slot. Additional jobs share spare
// slots with the other samples, subject to the current machine-wide limit.
export class SampleSlots {
  #waiting = new Set();
  #extra = 0;
  #extraLimit = 0;
  #limit = 1;
  #active = 0;

  constructor(onActivity = () => {}) {
    this.onActivity = onActivity;
  }

  get active() { return this.#active; }

  setCapacity(limit, reservedSamples) {
    this.#limit = limit;
    this.#extraLimit = Math.max(0, limit - reservedSamples);
    this.#dispatch();
  }

  forSample() {
    const sample = { active: 0 }, requests = new Map();
    return {
      request: (id, grant) => {
        const request = { sample, grant };
        requests.set(id, request);
        this.#waiting.add(request);
        this.#dispatch();
      },
      release: id => {
        const request = requests.get(id);
        if (!requests.delete(id)) return;
        if (!this.#waiting.delete(request)) this.#adjust(sample, -1);
        this.#dispatch();
      },
      close: () => {
        for (const request of requests.values()) this.#waiting.delete(request);
        requests.clear();
        this.#adjust(sample, -sample.active);
        this.#dispatch();
      },
    };
  }

  #adjust(sample, delta) {
    if (!delta) return;
    this.#extra -= Math.max(0, sample.active - 1);
    sample.active += delta;
    this.#extra += Math.max(0, sample.active - 1);
    this.#active += delta;
    this.onActivity(this.#active);
  }

  #dispatch() {
    for (const request of this.#waiting) {
      if (this.#active >= this.#limit) break;
      if (this.#extra > this.#extraLimit || (request.sample.active && this.#extra === this.#extraLimit)) continue;
      this.#waiting.delete(request);
      this.#adjust(request.sample, 1);
      request.grant();
    }
  }
}
