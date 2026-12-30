/**
 * A SpacetimeDB on localhost that answers as the module does, for the functions
 * a send needs. scripts/test-spacetime.sh runs the same against the real module.
 */
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';

export const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  );

export class FakeSpacetime {
  /** Every function called since the last `calls = []`, without the heartbeat. */
  calls: string[] = [];
  /** recipient_did → [record JSON, created_at] */
  records = new Map<string, [string, number]>();
  /** message_id → submit_message arguments */
  messages = new Map<string, any[]>();
  /** message_id → [status, channel_used] of its ack, as submit_message and update_ack leave it */
  acks = new Map<string, [string, string | null]>();
  /** write_agent_inbox arguments */
  inbox: any[][] = [];
  /** sender_did → plan, as the operator writes `sender_plans` */
  plans = new Map<string, string>();
  /** sender_did → delivered messages this month; update_ack counts the first `delivered` */
  delivered = new Map<string, number>();
  private counted = new Set<string>();
  /** message_ids that `mark_inbox_read` marked */
  read = new Set<string>();
  /** Entries per `list_inbox` page */
  inboxPage = Infinity;
  /** Signatures `use_request` has seen */
  usedRequests = new Set<string>();
  /** Called before each answer, to change the state between calls. */
  before?: (name: string) => void;
  /** Function name (or `sql`) → [HTTP status, body], or 'silent', instead of the normal answer. */
  broken: Record<string, [number, string] | 'silent'> = {};

  readonly server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const name = req.url!.split('/').pop()!;
    if (name !== 'register_node') this.calls.push(name);
    this.before?.(name);
    const broken = this.broken[name];
    if (broken === 'silent') return;
    const [status, answer] = broken ?? this.answer(name, name === 'sql' ? [body] : JSON.parse(body));
    res.statusCode = status;
    res.end(answer);
  });

  /** Messages from one sender to one recipient since `since`. */
  private count(sender: string, recipient: string, since: number): number {
    return [...this.messages.values()]
      .filter((m) => m[1] === sender && m[3] === recipient && m[8] >= since).length;
  }

  private answer(name: string, args: any[]): [number, string] {
    const ok = (value: unknown): [number, string] => [200, JSON.stringify([0, value])];
    switch (name) {
      case 'get_preferences': {
        const record = this.records.get(args[0]);
        return ok(record ? [0, record[0]] : [1, []]);
      }
      case 'put_preferences': {
        const [did, json, created_at] = args;
        if ((this.records.get(did)?.[1] ?? 0) >= created_at) return ok(false);
        this.records.set(did, [json, created_at]);
        return ok(true);
      }
      case 'count_messages_since':
        return ok(this.count(args[0], args[1], args[2]));
      case 'submit_message':
      case 'submit_message_within_limit':
        if (this.messages.has(args[0])) return [530, 'duplicate message_id'];
        if (args.length > 12 && this.count(args[1], args[3], args[13]) >= args[12]) return [530, 'rate limit exceeded'];
        this.messages.set(args[0], args);
        this.acks.set(args[0], ['pending', null]);
        return [200, ''];
      case 'update_ack': {
        const message = this.messages.get(args[0]);
        if (message) this.acks.set(args[0], [args[1], args[2].some ?? null]);
        if (args[1] === 'delivered' && message && !this.counted.has(args[0])) {
          this.counted.add(args[0]);
          this.delivered.set(message[1], (this.delivered.get(message[1]) ?? 0) + 1);
        }
        return [200, ''];
      }
      case 'sender_month': {
        const plan = this.plans.get(args[0]);
        return ok([plan === undefined ? [1, []] : [0, plan], this.delivered.get(args[0]) ?? 0]);
      }
      case 'use_request':
        if (this.usedRequests.has(args[0])) return ok(false);
        this.usedRequests.add(args[0]);
        return ok(true);
      case 'write_agent_inbox':
        this.inbox.push(args);
        return [200, ''];
      case 'list_inbox': {
        // `inboxPage` entries per page; `after` must be one of this recipient's.
        const [did, unreadOnly, after] = args;
        const mine = this.inbox.filter((m) => m[1] === did);
        const start = after === '' ? 0 : mine.findIndex((m) => m[0] === after) + 1;
        if (start === 0 && after !== '') return ok([1, []]);
        const rows = mine.slice(start)
          .map((m) => [...m, this.read.has(m[0])])
          .filter((m) => !(unreadOnly && m[8]));
        return ok([0, [rows.slice(0, this.inboxPage), rows.length > this.inboxPage]]);
      }
      case 'mark_inbox_read': {
        const found = this.inbox.some((m) => m[0] === args[1] && m[1] === args[0]);
        if (found) this.read.add(args[1]);
        return ok(found);
      }
      case 'sql': {
        // Only the acks lookup by message_id has rows: every stored message has an ack.
        const id = /^SELECT \* FROM acks WHERE message_id = '((?:[^']|'')*)'$/.exec(args[0])?.[1]?.replace(/''/g, "'");
        const ack = id !== undefined && this.messages.has(id) ? this.acks.get(id) : undefined;
        const rows = ack ? [[id, ack[0], ack[1] === null ? [1, []] : [0, ack[1]]]] : [];
        const elements = ['message_id', 'status', 'channel_used'].map((name) => ({ name: { some: name } }));
        return [200, JSON.stringify([{ schema: { elements }, rows }])];
      }
      default:
        return [200, ''];
    }
  }
}
