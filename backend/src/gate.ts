// Limits on slow work shared by all clients (planning, header pages, sends,
// publishing): a few run at once, a few more wait in line, and no single
// client (IP, or IPv6 /64) can hold more than its share of either.

/** The rate-limit and fairness key for a client: an IPv4 address, or an IPv6 /64. */
export function clientKey(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1]!;
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return full.slice(0, 4).map((x) => x.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

export interface GateOptions {
  /** Running at once, for all clients. */
  running: number;
  /** Waiting in line, for all clients. */
  waiting: number;
  /** Running plus waiting, for one client. */
  perClient: number;
}

export interface Gate {
  /**
   * Run `work` when a place frees up. Returns null at once (nothing run) when
   * the line is full or this client already holds its share.
   */
  run<T>(client: string, work: () => Promise<T>): Promise<{ value: T } | null>;
  /** For tests and status. */
  stats(): { running: number; waiting: number };
}

export function makeGate(o: GateOptions): Gate {
  let running = 0;
  const line: (() => void)[] = [];
  const held = new Map<string, number>();

  const release = (client: string) => {
    const n = (held.get(client) ?? 1) - 1;
    if (n <= 0) held.delete(client);
    else held.set(client, n);
    const next = line.shift();
    // The place passes straight to the next in line (running stays the same),
    // so a request arriving in between can never take it as well.
    if (next) next();
    else running--;
  };

  return {
    async run(client, work) {
      if ((held.get(client) ?? 0) >= o.perClient) return null;
      if (running >= o.running && line.length >= o.waiting) return null;
      held.set(client, (held.get(client) ?? 0) + 1);
      if (running < o.running) running++;
      else await new Promise<void>((resolve) => line.push(resolve));
      try {
        return { value: await work() };
      } finally {
        release(client);
      }
    },
    stats: () => ({ running, waiting: line.length }),
  };
}
