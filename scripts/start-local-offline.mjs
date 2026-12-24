// Preloaded into the server by start-local.mjs: refuse any TCP connection that
// leaves this machine, so no request can reach SoundCloud or anything else.
import net from 'node:net';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1']);
const connect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function (...args) {
  // net.connect() passes its arguments on already normalised, as one array.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const options = typeof first === 'object' && first !== null ? first : { port: first, host: second };
  const host = typeof options.host === 'string' ? options.host : 'localhost';
  if (!options.path && !LOCAL.has(host)) {
    const error = new Error(`start-local: blocked a connection to ${host}`);
    console.error(error.message);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};
