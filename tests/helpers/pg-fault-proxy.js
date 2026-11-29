/**
 * A TCP proxy between a Prisma client and a real Postgres that can lose a
 * connection at a chosen statement, the way a failover or a dropped socket
 * does. For the integration suites that need a real database to be wrong in
 * a realistic way; nothing here is used by the server.
 *
 * It reads the client's side of the wire protocol only far enough to know
 * which SQL a message executes: simple queries ('Q'), and for the extended
 * protocol the statement a Bind ('B') refers to, remembered from its Parse
 * ('P'). TLS would hide all of that, so connect with `sslmode=disable`.
 *
 *   const proxy = await startPgFaultProxy({ host, port });
 *   proxy.fault = (sql) => (/^COMMIT/i.test(sql) ? 'after' : null);
 *
 * `fault(sql, { connection })` returns:
 *   - 'before': the connection dies and the statement never reaches Postgres;
 *   - 'after':  the statement reaches Postgres and runs, the client never
 *               hears the answer (a lost acknowledgement);
 *   - a promise: the statement is held back until it settles, then judged
 *               by what it resolved to (a slow network, or a point at which
 *               the test wants something else to happen first);
 *   - anything else: forwarded.
 *
 * `blackout(ms)` refuses new connections for that long; `connectDelayMs`
 * makes every new connection that slow to come up (a pool reconnecting after
 * a failover); `killAll()` drops every open one; `log` holds
 * `[connection, sql]` for every statement seen.
 */
import net from 'node:net';

const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;

export async function startPgFaultProxy({ host = '127.0.0.1', port = 5432 } = {}) {
  const sockets = new Set();
  let nextConnection = 0;
  let blackoutUntil = 0;
  const proxy = { fault: null, log: [], port: 0, connections: 0, connectDelayMs: 0 };

  const server = net.createServer((client) => {
    if (Date.now() < blackoutUntil) { client.destroy(); return; }
    const connection = nextConnection += 1;
    proxy.connections += 1;
    if (proxy.connectDelayMs > 0) {
      client.pause();
      setTimeout(() => client.resume(), proxy.connectDelayMs);
    }
    const upstream = net.connect({ host, port });
    sockets.add(client).add(upstream);
    const statements = new Map();       // prepared statement name → SQL
    let buffered = Buffer.alloc(0);
    let started = false;                // the startup packet has no type byte
    let dead = false;

    const kill = () => {
      dead = true;
      client.destroy();
      upstream.destroy();
    };
    const cleanup = () => { sockets.delete(client); sockets.delete(upstream); };
    client.on('close', () => { cleanup(); upstream.destroy(); });
    upstream.on('close', () => { cleanup(); client.destroy(); });
    client.on('error', () => {});
    upstream.on('error', () => {});
    upstream.on('data', (chunk) => { if (!dead) client.write(chunk); });

    const cstring = (payload, from) => {
      const end = payload.indexOf(0, from);
      return [payload.toString('utf8', from, end), end + 1];
    };

    let held = false;                   // a statement is waiting on a promise
    let pending;                        // what that promise resolved to
    const pump = () => {
      for (;;) {
        if (dead || held) return;
        if (!started) {
          if (buffered.length < 8) return;
          const length = buffered.readInt32BE(0);
          if (buffered.length < length) return;
          const code = buffered.readInt32BE(4);
          upstream.write(buffered.subarray(0, length));
          buffered = buffered.subarray(length);
          if (code !== SSL_REQUEST && code !== GSS_REQUEST) started = true;
          continue;
        }
        if (buffered.length < 5) return;
        const length = 1 + buffered.readInt32BE(1);
        if (buffered.length < length) return;
        const message = buffered.subarray(0, length);
        buffered = buffered.subarray(length);
        const type = String.fromCharCode(message[0]);
        const payload = message.subarray(5);

        let sql = null;
        if (type === 'Q') {
          [sql] = cstring(payload, 0);
        } else if (type === 'P') {
          const [name, next] = cstring(payload, 0);
          statements.set(name, cstring(payload, next)[0]);
        } else if (type === 'B') {
          const [, next] = cstring(payload, 0);
          sql = statements.get(cstring(payload, next)[0]) ?? null;
        }
        if (sql !== null) {
          let verdict;
          if (pending !== undefined) {
            verdict = pending;
            pending = undefined;
          } else {
            proxy.log.push([connection, sql]);
            verdict = proxy.fault ? proxy.fault(sql, { connection }) : null;
          }
          if (verdict && typeof verdict.then === 'function') {
            // Put the message back and come back to it when the hold ends.
            held = true;
            buffered = Buffer.concat([message, buffered]);
            verdict.then((v) => v, () => null).then((v) => {
              held = false;
              pending = v ?? null;
              pump();
            });
            return;
          }
          if (verdict === 'before') { kill(); return; }
          if (verdict === 'after') {
            // Let Postgres run it, then drop the line without the answer.
            dead = true;
            upstream.write(message);
            upstream.write(buffered);
            client.destroy();
            setTimeout(() => upstream.destroy(), 250);
            return;
          }
        }
        upstream.write(message);
      }
    };
    client.on('data', (chunk) => {
      if (dead) return;
      buffered = Buffer.concat([buffered, chunk]);
      pump();
    });
  });

  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  proxy.port = server.address().port;
  proxy.blackout = (ms) => { blackoutUntil = Date.now() + ms; };
  proxy.killAll = () => { for (const socket of sockets) socket.destroy(); };
  proxy.close = () => new Promise((resolve) => {
    proxy.killAll();
    server.close(() => resolve());
  });
  /** `url` with host and port swapped for the proxy's, TLS off. */
  proxy.urlFor = (url) => {
    const target = new URL(url);
    target.hostname = '127.0.0.1';
    target.port = String(proxy.port);
    target.searchParams.set('sslmode', 'disable');
    return target.toString();
  };
  return proxy;
}
