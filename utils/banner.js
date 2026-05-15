let pkg = { version: 'unknown' };
try { pkg = require('../package.json'); } catch { /* fallback ke unknown */ }

const C = {
  reset:   '\x1b[0m',
  bold:    '\x1b[1m',
  dim:     '\x1b[2m',
  cyan:    '\x1b[36m',
  gray:    '\x1b[90m',
  green:   '\x1b[32m',
  yellow:  '\x1b[33m',
  red:     '\x1b[31m',
  white:   '\x1b[97m',
  blue:    '\x1b[34m',
  magenta: '\x1b[35m',
};

// Deteksi terminal yang support Unicode dengan baik.
// Windows CMD legacy (cmd.exe) sering tidak render ✓ ✕ ▲ ▼ dengan benar.
// Windows Terminal, PowerShell modern, dan semua Linux/Mac terminal OK.
//   WT_SESSION         | Windows Terminal env var
//   TERM_PROGRAM       | VS Code, iTerm, etc.
//   LANG/LC_ALL UTF-8  | Linux/Mac dengan UTF-8 locale
const _hasUnicodeSupport = (() => {
  if (process.platform !== 'win32') return true; // Linux/Mac selalu OK
  if (process.env.WT_SESSION) return true;       // Windows Terminal
  if (process.env.TERM_PROGRAM) return true;     // VS Code, etc.
  if (process.env.WSLENV) return true;           // WSL
  return false; // cmd.exe legacy | fallback ke ASCII
})();

/**
 * Symbol set | unicode untuk terminal modern, ASCII untuk Windows CMD legacy.
 * Pakai S.ok / S.warn / S.err / S.up / S.down di output supaya render konsisten.
 */
const S = _hasUnicodeSupport
  ? { ok: '✓', warn: '⚠', err: '✕', up: '▲', down: '▼', dot: '•', arrow: '→' }
  : { ok: '[OK]', warn: '[!]', err: '[X]', up: '^', down: 'v', dot: '*', arrow: '->' };

// Box-drawing banner. Content rows intentionally left-open (no right border)
// agar tidak confuse dengan ANSI/emoji width di terminal VPS.
function printBanner(subtitle, rows) {
  const W = 56;
  const hr = '═'.repeat(W);
  const o = (s = '') => process.stdout.write(s + '\n');

  o();
  o(`${C.cyan}╔${hr}╗${C.reset}`);

  const title = `  APEX ${subtitle}`;
  const ver = `  v${(pkg.version || 'unknown')}`;
  o(`${C.cyan}║${C.reset}${C.bold}${C.white}${title}${C.reset}${C.dim}${ver}${C.reset}`);

  o(`${C.cyan}╠${hr}╣${C.reset}`);

  for (const item of rows) {
    if (item === null) {
      o(`${C.cyan}║${C.reset}`);
      continue;
    }
    const [label, value, color] = item;
    const lbl = `  ${label}`.padEnd(22);
    o(`${C.cyan}║${C.reset}${C.dim}${lbl}${C.reset}${color || ''}${value}${C.reset}`);
  }

  o(`${C.cyan}╚${hr}╝${C.reset}`);
  o();
}

// ─── ASCII Logo ───────────────────────────────────────────────────────────────
// 3D low-poly diamond gem | rendered dengan ANSI colors.
// Upper half: bright cyan edges + dark blue surface
// Center equator: bright line (hottest edge / fault line)
// Lower half: darker surface (shadow side)
// Tip atas: laser beam + apex vertex
// Tip bawah: dim bottom vertex

function printLogo() {
  const w  = '\x1b[97m';  // bright white  | beam & apex
  const c  = '\x1b[96m';  // bright cyan   | edges / glow cracks
  const b  = '\x1b[94m';  // blue          | upper surface shading
  const dk = '\x1b[90m';  // dark gray     | lower surface / shadow
  const r  = '\x1b[0m';   // reset
  const o  = (s = '') => process.stdout.write(s + '\n');

  //        ←|| 10 spaces to center ||→
  o(`          ${w}│${r}`);               // laser beam
  o(`         ${c}·${w}│${c}·${r}`);      // beam glow halo
  o(`          ${w}◆${r}`);               // apex tip (bright white diamond)
  o(`         ${c}╱${w}│${c}╲${r}`);      // very tip facets
  o(`        ${c}╱${b}░${w}│${b}░${c}╲${r}`);    // upper facets | light surface
  o(`       ${c}╱${b}░░${w}│${b}░░${c}╲${r}`);   // upper facets wider
  o(`      ${c}╱${b}░░░${w}│${b}░░░${c}╲${r}`);  // upper facets widest
  o(`     ${c}╱════${w}╪${c}════╲${r}`);  // equator | hottest fault line
  o(`      ${c}╲${dk}▒▒▒${c}│${dk}▒▒▒${c}╱${r}`); // lower facets | shadow
  o(`       ${c}╲${dk}▒▒${c}│${dk}▒▒${c}╱${r}`);  // lower facets narrower
  o(`        ${c}╲${dk}▒${c}│${dk}▒${c}╱${r}`);   // lower facets narrowest
  o(`         ${c}╲${dk}│${c}╱${r}`);     // bottom point approach
  o(`          ${c}◇${r}`);               // bottom vertex (dim cyan)
  o('');
  o(`      ${c}▸${r} ${w}A P E X${r}  ${dk}v${(pkg.version || 'unknown')}${r}`);
  o('');
}

module.exports = { printBanner, printLogo, C, S, version: (pkg.version || 'unknown') };
