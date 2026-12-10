// The browser tests' ports (docs/tests.md → Browser tests): the usual ones by default, so `npm run test:<file>` works
// as always; parallel.sh runs several files at once, each on its own set, and hands them over in these variables.
//   E2E_FS_PORT / E2E_AUTH_PORT / E2E_ST_PORT — the Firestore, Auth and Storage emulators (8080, 9099, 9199): the page
//     is told them in localStorage fsEmulatorPorts (src/lib/firestore-backend.ts), beside fsEmulator
//   E2E_WEB_PORT — the site (dist/, run.sh, 8765); E2E_FN_PORT — the functions (server.py, 5055); E2E_NEXT_PORT — /next's
//     own server (next.test.js, 8766)
const port = (name, usual) => {
  const v = process.env[name];
  if (v == null || v === '') return usual;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name}=${v}: not a port`);
  return n;
};
const FS = port('E2E_FS_PORT', 8080), AUTH = port('E2E_AUTH_PORT', 9099), ST = port('E2E_ST_PORT', 9199);
const WEB = port('E2E_WEB_PORT', 8765), FN = port('E2E_FN_PORT', 5055), NEXT = port('E2E_NEXT_PORT', 8766);
// a pattern matching a port in a URL (`:<port>/…`), its digits escaped for a RegExp
const portRe = (p, rest = '') => new RegExp(':' + p + '\\/' + rest);
module.exports = {
  FS, AUTH, ST, WEB, FN, NEXT,
  BASE: `http://127.0.0.1:${WEB}/`,
  FN_URL: `http://127.0.0.1:${FN}`,
  NEXT_URL: `http://127.0.0.1:${NEXT}`,
  // the value of localStorage fsEmulatorPorts: firestore,auth,storage
  EMU_PORTS: `${FS},${AUTH},${ST}`,
  portRe,
};
