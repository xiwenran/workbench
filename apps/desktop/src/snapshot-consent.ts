import { randomUUID } from "node:crypto";

/** A chosen window ticket is short lived, single use and never exposes native ids to the page. */
export class SnapshotConsent {
  #tickets = new Map<string, { sourceId: string; expiresAt: number }>();
  clear() { this.#tickets.clear(); }
  list(sources: Array<{ id: string; name: string }>, now = Date.now()) {
    this.#tickets.clear();
    return sources.map((source) => {
      const token = randomUUID(); this.#tickets.set(token, { sourceId: source.id, expiresAt: now + 120_000 });
      return { token, name: source.name };
    });
  }
  consume(token: unknown, now = Date.now()): string {
    const ticket = typeof token === "string" ? this.#tickets.get(token) : undefined;
    this.#tickets.clear();
    if (!ticket || ticket.expiresAt <= now) throw new Error("窗口选择已失效，请重新选择");
    return ticket.sourceId;
  }
}
