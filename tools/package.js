// Builds dist/vivarium-dual-subtitles-<version>.zip containing only the extension files.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });
const out = path.join(dist, `vivarium-dual-subtitles-${version}.zip`);
fs.rmSync(out, { force: true });
execFileSync('zip', ['-r', '-q', out, 'manifest.json', 'src', 'icons', '-x', 'icons/icon.svg'], { cwd: root, stdio: 'inherit' });
console.log('Wrote', path.relative(root, out));
