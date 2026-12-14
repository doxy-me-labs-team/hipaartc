// Builds the npm package from public/sdk.js (the same file hipaartc.com serves),
// with the default server baked in.
import fs from 'node:fs';
const BASE = process.env.HIPAARTC_URL || 'https://hipaartc.com';
const src = fs.readFileSync(new URL('../public/sdk.js', import.meta.url), 'utf8').replaceAll('{{BASE_URL}}', BASE);
const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const body = src.replace("version: '0.1.0'", `version: '${pkg.version}'`);
fs.mkdirSync(new URL('./dist/', import.meta.url), { recursive: true });
// The SDK is an IIFE that assigns globalThis.HipaaRTC. Wrap it so bundlers
// get real exports, and so importing it during SSR (Next.js) is harmless.
const esm = `${body}\nconst api = globalThis.HipaaRTC;\nexport const joinRoom = api.joinRoom;\nexport const createRoomId = api.createRoomId;\nexport const version = api.version;\nexport default api;\n`;
const cjs = `${body.replace(/if \(typeof module !== 'undefined' && module.exports\) module.exports = api;\n/, '')}\nmodule.exports = globalThis.HipaaRTC;\nmodule.exports.default = globalThis.HipaaRTC;\n`;
fs.writeFileSync(new URL('./dist/index.js', import.meta.url), esm);
fs.writeFileSync(new URL('./dist/index.cjs', import.meta.url), cjs);
fs.copyFileSync(new URL('./index.d.ts', import.meta.url), new URL('./dist/index.d.ts', import.meta.url));
console.log(`built hipaartc@${pkg.version} (server ${BASE})`);
