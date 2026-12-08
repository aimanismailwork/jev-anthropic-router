import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export interface DecisionLog {
  write(entry: Record<string, unknown>): Promise<void>;
}

/** Appends one JSON line per decision, in order. A failed write is reported once and never blocks traffic. */
export class JsonlDecisionLog implements DecisionLog {
  #queue: Promise<void>;
  #warned = false;

  constructor(readonly path: string) {
    this.#queue = mkdir(dirname(path), { recursive: true }).then(() => undefined);
  }

  write(entry: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    this.#queue = this.#queue
      .then(() => appendFile(this.path, line))
      .catch(error => {
        if (this.#warned) return;
        this.#warned = true;
        process.stderr.write(`jev-anthropic: decision log ${this.path} is not writable: ${String(error)}\n`);
      });
    return this.#queue;
  }
}
