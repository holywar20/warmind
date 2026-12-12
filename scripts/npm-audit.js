// Reads `npm audit --json` for the Warmind app and prints a short summary:
// one line per vulnerable package, its severity, whether it is direct, and the fix npm offers.
// Read-only: it never runs `npm audit fix`. Run from warmind/app ( AUDIT-5291, notes 9 and 23 ).
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const appDir = path.resolve(__dirname, '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const res = spawnSync(npm, ['audit', '--json'], { cwd: appDir, encoding: 'utf8', shell: process.platform === 'win32' });

let report;
try {
  report = JSON.parse(res.stdout);
} catch {
  console.error('npm audit did not return JSON. stderr:\n' + res.stderr + '\nstdout:\n' + res.stdout);
  process.exit(1);
}

const meta = report.metadata && report.metadata.vulnerabilities;
console.log('totals: ' + JSON.stringify(meta));
for (const [name, v] of Object.entries(report.vulnerabilities || {})) {
  const via = (v.via || []).map((x) => (typeof x === 'string' ? 'via ' + x : `${x.title} ( ${x.url} ) range ${x.range}`)).join(' | ');
  const fix = v.fixAvailable === true ? 'fix available' : v.fixAvailable ? `fix: ${v.fixAvailable.name}@${v.fixAvailable.version}${v.fixAvailable.isSemVerMajor ? ' ( SEMVER MAJOR )' : ''}` : 'no fix';
  console.log(`${v.severity.padEnd(8)} ${name}${v.isDirect ? ' ( direct )' : ''} · ${fix}\n         ${via}`);
}
