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
  /** write_agent_inbox arguments */
  inbox: any[][] = [];
  /** Function name (or `sql`) → [HTTP status, body], or 'silent', instead of the normal answer. */
  broken: Record<string, [number, string] | 'silent'> = {};

  readonly server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const name = req.url!.split('/').pop()!;
    if (name !== 'register_node') this.calls.push(name);
    const broken = this.broken[name];
    if (broken === 'silent') return;
    const [status, answer] = broken ?? this.answer(name, name === 'sql' ? [] : JSON.parse(body));
    res.statusCode = status;
    res.end(answer);
  });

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
      case 'count_messages_since': {
        const [sender, recipient, since] = args;
        return ok([...this.messages.values()]
          .filter((m) => m[1] === sender && m[3] === recipient && m[8] >= since).length);
      }
      case 'submit_message':
        if (this.messages.has(args[0])) return [530, 'duplicate message_id'];
        this.messages.set(args[0], args);
        return [200, ''];
      case 'write_agent_inbox':
        this.inbox.push(args);
        return [200, ''];
      case 'sql':
        return [200, JSON.stringify([{ schema: { elements: [{ name: { some: 'message_id' } }] }, rows: [] }])];
      default:
        return [200, ''];
    }
  }
}
