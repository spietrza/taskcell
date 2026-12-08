// Test-only preload (NODE_OPTIONS=--import): every DNS lookup in the proxy takes 400 ms, so a CONNECT verdict is
// still pending while a test sends its snapshot request.
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';

const lookup = dns.lookup;
dns.lookup = async (...args) => {
  await new Promise((resolve) => setTimeout(resolve, 400));
  return lookup(...args);
};
syncBuiltinESMExports();
