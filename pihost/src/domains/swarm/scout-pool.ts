/**
 * Runtime scout pool: reconciles live worker loops against a desired roster of
 * scout slots. Spawning starts a new loop; retirement signals the loop to stop
 * after its current intent, so population changes never cancel in-flight work.
 * The start function is injected, keeping the controller deterministic and
 * testable without a database or model.
 */

export interface ScoutSlot {
  id: number;
  hint: string | null;
  retire: AbortController;
}

export interface ScoutChange {
  spawned: number;
  retired: number;
  active: number;
}

interface InternalSlot extends ScoutSlot {
  started: boolean;
}

export class ScoutPool {
  private slots = new Map<number, InternalSlot>();
  private running = new Set<Promise<void>>();
  private nextId = 1;

  constructor(
    private readonly start: (id: number, retire: AbortSignal, hint: () => string | null) => Promise<void>,
  ) {}

  get active(): number {
    return this.slots.size;
  }

  roster(): { id: number; hint: string | null }[] {
    return [...this.slots.values()]
      .map((slot) => ({ id: slot.id, hint: slot.hint }))
      .sort((a, b) => a.id - b.id);
  }

  /**
   * Match live scout slots to the desired roster. Existing slots keep their
   * identity and receive the updated lineage hint in place; surplus slots are
   * retired from the tail (highest ids first) and missing slots are spawned.
   */
  reconcile(roster: readonly (string | null)[]): ScoutChange {
    const ordered = [...this.slots.values()].sort((a, b) => a.id - b.id);
    let retired = 0;
    let spawned = 0;

    while (ordered.length > roster.length) {
      const slot = ordered.pop()!;
      slot.retire.abort();
      this.slots.delete(slot.id);
      retired++;
    }

    while (ordered.length < roster.length) {
      const id = this.nextId++;
      const retire = new AbortController();
      const slot: InternalSlot = { id, hint: null, retire, started: false };
      ordered.push(slot);
      spawned++;
    }

    for (let index = 0; index < ordered.length; index++) {
      const slot = ordered[index]!;
      slot.hint = roster[index] ?? null;
      if (!slot.started) {
        slot.started = true;
        this.slots.set(slot.id, slot);
        const promise = Promise.resolve()
          .then(() => this.start(slot.id, slot.retire.signal, () => slot.hint))
          .catch(() => {})
          .finally(() => {
            this.running.delete(promise);
            if (this.slots.get(slot.id) === slot) this.slots.delete(slot.id);
          });
        this.running.add(promise);
      } else if (!this.slots.has(slot.id)) {
        this.slots.set(slot.id, slot);
      }
    }

    return { spawned, retired, active: this.slots.size };
  }

  /** Retire every slot and wait for all loops (including already-retiring ones) to exit. */
  async stopAll(): Promise<void> {
    const slots = [...this.slots.values()];
    this.slots.clear();
    for (const slot of slots) slot.retire.abort();
    await Promise.allSettled([...this.running]);
  }
}
