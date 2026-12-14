// Freezes the current SDK as an immutable, versioned file with an SRI hash:
//   public/v/<version>/sdk.js   (served forever at https://hipaartc.com/v/<version>/sdk.js)
//   worker/sdk-release.json     ({ version, sri } used to fill in the docs)
// Version comes from sdk/package.json. Run after changing public/sdk.js:
//   node scripts/release-sdk.mjs
import fs from 'node:fs';
import crypto from 'node:crypto';

const root = new URL('..', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');
const { version } = JSON.parse(read('sdk/package.json'));
const BASE = 'https://hipaartc.com';

const body = read('public/sdk.js')
  .replaceAll('{{BASE_URL}}', BASE)
  .replace(/version: '[^']*'/, `version: '${version}'`);
const dir = new URL(`public/v/${version}/`, root);
const file = new URL('sdk.js', dir);

if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== body && !process.argv.includes('--force')) {
  console.error(`v${version} already exists with different contents. Versions are immutable: bump sdk/package.json.`);
  process.exit(1);
}
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(file, body);
fs.writeFileSync(new URL('sdk.mjs', dir), `// HipaaRTC SDK v${version} as an ES module. Pin with integrity, or use npm: npm install hipaartc\nimport './sdk.js';\nexport const { joinRoom, createRoomId, version } = globalThis.HipaaRTC;\nexport default globalThis.HipaaRTC;\n`);
const sri = 'sha384-' + crypto.createHash('sha384').update(body).digest('base64');
fs.writeFileSync(new URL('worker/sdk-release.json', root), JSON.stringify({ version, sri }, null, 2) + '\n');
console.log(`hipaartc v${version}\n  ${BASE}/v/${version}/sdk.js\n  ${sri}`);
