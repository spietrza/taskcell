// Test-only preload (NODE_OPTIONS=--import): every DNS lookup in the proxy answers a public address, and every
// outbound net.connect is redirected to the local UPSTREAM_PORT (0 or unset: refused), so a CONNECT can succeed or fail
// at the upstream without any network.
import dns from 'node:dns/promises';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
const connect = net.connect;
net.connect = (_options, cb) => connect({ host: '127.0.0.1', port: Number(process.env.UPSTREAM_PORT ?? '1') }, cb);
syncBuiltinESMExports();
