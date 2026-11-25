// Generates the switchboard graphics as SVG files in this folder.
// Run: node docs/brand/generate.mjs   (then render PNGs, see README.md here)
//
// Concept: show it working. An assistant reads a ServiceNow incident through
// switchboard, then wants to add a work note. On a production instance that
// write stops and waits for the user's OK (docs/tools.md: incident_add_note,
// confirmation "on production"). All ticket data below is made up.

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = dirname(fileURLToPath(import.meta.url));

const C = {
  cobalt: '#2C3770',
  onCobalt: '#FFFFFF',
  onCobaltSoft: '#D2D6E6',
  ink: '#141A3D',
  muted: '#5E6687',
  line: '#E3E6F0',
  tint: '#EEF0FB',
  paper: '#FFFFFF',
  amber: '#FFB224',
  amberWash: '#FFF5DC',
  amberLine: '#F2D39A',
  amberInk: '#7A4A00',
  teal: '#0E7F62',
  tealWash: '#E3F4EE',
};

const DISPLAY = "Bahnschrift, 'DIN Alternate', 'Barlow', 'Segoe UI', sans-serif";
const SANS = "'Segoe UI', 'Inter', 'Helvetica Neue', Arial, sans-serif";
const MONO = "Consolas, 'Cascadia Code', Menlo, monospace";

const URL = 'github.com/cshipleygit/switchboard';
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

// Rough Segoe UI advance widths, for sizing bubbles and pills.
function textW(t, size) {
  let u = 0;
  for (const ch of t) {
    if ("il.,'’|!:".includes(ch)) u += 0.26;
    else if ('fjrt-'.includes(ch)) u += 0.36;
    else if (ch === ' ') u += 0.27;
    else if ('mwMW'.includes(ch)) u += 0.82;
    else if (/[A-Z0-9]/.test(ch)) u += 0.6;
    else u += 0.53;
  }
  return u * size;
}

function defs() {
  return `<defs>
  <pattern id="jacks" width="44" height="44" patternUnits="userSpaceOnUse">
    <circle cx="22" cy="22" r="5.5" fill="none" stroke="#FFFFFF" stroke-opacity="0.09" stroke-width="1.5"/>
  </pattern>
  <radialGradient id="fade" cx="0.75" cy="0.5" r="0.75">
    <stop offset="0" stop-color="#FFFFFF" stop-opacity="1"/>
    <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
  </radialGradient>
  <mask id="jackMask"><rect width="100%" height="100%" fill="url(#fade)"/></mask>
  <filter id="shadow" x="-20%" y="-20%" width="140%" height="150%">
    <feGaussianBlur in="SourceAlpha" stdDeviation="20" result="b"/>
    <feOffset in="b" dy="20" result="o"/>
    <feFlood flood-color="#0E1330" flood-opacity="0.45"/>
    <feComposite in2="o" operator="in" result="s"/>
    <feMerge><feMergeNode in="s"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
</defs>`;
}

function background(w, h) {
  return `<rect width="${w}" height="${h}" fill="${C.cobalt}"/>
<rect width="${w}" height="${h}" fill="url(#jacks)" mask="url(#jackMask)"/>`;
}

// Logo mark: a patch cord bent into an "s", an open socket at one end and
// the amber plug (the connection being made) at the other.
function markShape() {
  return `<rect width="64" height="64" rx="16" fill="${C.paper}"/>
  <path d="M43 17 C 38 11, 22 11, 22 22 C 22 31, 42 30, 42 41 C 42 52, 26 53, 21 47" fill="none" stroke="${C.cobalt}" stroke-width="6.5" stroke-linecap="round"/>
  <circle cx="44" cy="17" r="6.5" fill="${C.paper}" stroke="${C.ink}" stroke-width="3.5"/>
  <circle cx="20" cy="47" r="6.5" fill="${C.amber}" stroke="${C.ink}" stroke-width="3.5"/>`;
}
function mark(x, y, s) {
  return `<g transform="translate(${x} ${y}) scale(${s / 64})">${markShape()}</g>`;
}

function lockup(x, y, size = 44) {
  return `${mark(x, y, size)}
<text x="${x + size * 1.3}" y="${y + size * 0.73}" font-family="${DISPLAY}" font-weight="600" font-size="${size * 0.8}" fill="${C.onCobalt}">switchboard</text>`;
}

function lines(
  x,
  y,
  arr,
  { size, lh, family = SANS, weight = 400, fill = C.ink, anchor = 'start' },
) {
  return arr
    .map(
      (t, i) =>
        `<text x="${x}" y="${y + i * lh}" font-family="${family}" font-weight="${weight}" font-size="${size}" fill="${fill}" text-anchor="${anchor}">${esc(t)}</text>`,
    )
    .join('\n');
}

function pill(xRight, cy, label, fg, bg, { check = false } = {}) {
  const size = 13;
  const w = textW(label, size) + (check ? 40 : 24);
  const x = xRight - w;
  let s = `<rect x="${x}" y="${cy - 13}" width="${w}" height="26" rx="13" fill="${bg}"/>`;
  if (check) {
    s += `<path d="M${x + 12} ${cy} l4 4 l8 -8" fill="none" stroke="${fg}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  s += `<text x="${x + (check ? 30 : 12)}" y="${cy + 4.5}" font-family="${SANS}" font-weight="600" font-size="${size}" fill="${fg}">${esc(label)}</text>`;
  return s;
}

// One tool call row: the tool name, its target, and the tier pill.
function toolRow(y, name, target, tier) {
  const read = tier === 'read';
  return `<rect x="24" y="${y}" width="592" height="46" rx="10" fill="#FAFBFE" stroke="${C.line}"/>
<g transform="translate(46 ${y + 23})"><circle r="9" fill="none" stroke="${C.muted}" stroke-width="2"/><circle r="3.2" fill="${C.muted}"/></g>
<text x="66" y="${y + 28.5}" font-family="${MONO}" font-size="16" fill="${C.ink}">${name}</text>
<text x="${66 + name.length * 8.8 + 12}" y="${y + 28.5}" font-family="${SANS}" font-size="15" fill="${C.muted}">${esc(target)}</text>
${read ? pill(604, y + 23, 'read', C.teal, C.tealWash, { check: true }) : pill(604, y + 23, 'write: waiting for you', C.amberInk, C.amberWash)}`;
}

function cursor(x, y) {
  return `<path transform="translate(${x} ${y})" d="M0 0 L0 22 L6 16.5 L10.5 26 L14 24.4 L9.6 15 L17 15 Z" fill="${C.ink}" stroke="${C.paper}" stroke-width="1.6" stroke-linejoin="round"/>`;
}

function confirmCard(y) {
  return `<rect x="24" y="${y}" width="592" height="190" rx="12" fill="${C.amberWash}" stroke="${C.amber}" stroke-width="2.5"/>
<text x="48" y="${y + 38}" font-family="${SANS}" font-weight="700" font-size="18" fill="${C.ink}">Confirm a write on production</text>
<text x="48" y="${y + 66}" font-family="${SANS}" font-size="15.5" fill="${C.ink}">Add an internal work note to INC0010023 on prod:</text>
<rect x="48" y="${y + 82}" width="544" height="42" rx="8" fill="${C.paper}" stroke="${C.amberLine}"/>
<text x="64" y="${y + 108}" font-family="${SANS}" font-size="15.5" font-style="italic" fill="${C.ink}">Vendor engaged. Fix expected within 30 minutes.</text>
<rect x="48" y="${y + 138}" width="112" height="36" rx="8" fill="${C.ink}"/>
<text x="104" y="${y + 161.5}" text-anchor="middle" font-family="${SANS}" font-weight="600" font-size="15.5" fill="${C.paper}">Approve</text>
<rect x="172" y="${y + 138}" width="104" height="36" rx="8" fill="${C.paper}" stroke="#C9CEDF" stroke-width="1.5"/>
<text x="224" y="${y + 161.5}" text-anchor="middle" font-family="${SANS}" font-weight="600" font-size="15.5" fill="${C.ink}">Decline</text>
${cursor(146, y + 166)}`;
}

function titleBar(w) {
  const status = 'switchboard connected to prod';
  const tw = textW(status, 13.5);
  return `<text x="24" y="33" font-family="${SANS}" font-weight="600" font-size="15.5" fill="${C.ink}">Assistant</text>
<circle cx="${w - 24 - tw - 12}" cy="28" r="4.5" fill="${C.teal}"/>
<text x="${w - 24}" y="33" text-anchor="end" font-family="${SANS}" font-size="13.5" fill="${C.muted}">${status}</text>
<line x1="0" y1="54" x2="${w}" y2="54" stroke="${C.line}"/>`;
}

// The full conversation window, 640 wide in its own units.
function chatWindow(x, y, scale) {
  const W = 640;
  const H = 652;
  const user = ['What’s happening with INC0010023? Add a', 'work note that the vendor is on it.'];
  const bw = Math.max(...user.map((t) => textW(t, 16))) + 36;
  const body = `
<rect width="${W}" height="${H}" rx="18" fill="${C.paper}"/>
${titleBar(W)}
<rect x="${W - 24 - bw}" y="76" width="${bw}" height="76" rx="16" fill="${C.tint}"/>
${lines(W - 24 - bw + 18, 108, user, { size: 16, lh: 25 })}
${toolRow(174, 'incident_get', 'INC0010023', 'read')}
${lines(26, 252, ['Email is down for the 4th-floor sales team. It’s a P2', 'with the Network group, and the vendor ticket is open.'], { size: 16, lh: 25 })}
${toolRow(312, 'incident_add_note', 'work note', 'write')}
${confirmCard(378)}
<text x="26" y="${H - 34}" font-family="${SANS}" font-size="13.5" fill="${C.muted}">Reads run straight away. Writes need the write tier, and on production they also need your OK.</text>`;
  return `<g transform="translate(${x} ${y}) scale(${scale})" filter="url(#shadow)">${body}</g>`;
}

// Just the moment that matters: the write waiting for approval.
function confirmWindow(x, y, scale) {
  const W = 640;
  const H = 300;
  const body = `
<rect width="${W}" height="${H}" rx="18" fill="${C.paper}"/>
<g transform="translate(0 -290)">
${toolRow(312, 'incident_add_note', 'work note', 'write')}
${confirmCard(378)}
</g>`;
  return `<g transform="translate(${x} ${y}) scale(${scale})" filter="url(#shadow)">${body}</g>`;
}

const svg = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<title>switchboard: an open-source MCP server for ServiceNow</title>
${defs()}
${background(w, h)}
${body}
</svg>
`;

const SUB = [
  'An open-source MCP server with 116 tools.',
  'Read-only until you turn writes on.',
  'Production changes wait for your OK.',
];

function landscape(w, h) {
  const t = (h - 640) / 2;
  // Narrower canvases get a smaller window so it clears the headline.
  const ww = Math.min(600, w - 640);
  const margin = w >= 1280 ? 72 : 48;
  const body = `
${lockup(72, 64 + t, 44)}
${lines(70, 214 + t, ['Put your AI', 'assistant to work', 'in ServiceNow.'], { size: 60, lh: 64, family: DISPLAY, weight: 600, fill: C.onCobalt })}
${lines(72, 416 + t, SUB, { size: 19.5, lh: 30, fill: C.onCobaltSoft })}
<text x="72" y="${576 + t}" font-family="${SANS}" font-weight="600" font-size="17" fill="${C.onCobalt}">${URL}</text>
${chatWindow(w - margin - ww, (h - 652 * (ww / 640)) / 2 + 4, ww / 640)}`;
  return svg(w, h, body);
}

function square(s) {
  const body = `
${lockup(84, 76, 48)}
${lines(80, 250, ['Put your AI assistant', 'to work in ServiceNow.'], { size: 84, lh: 86, family: DISPLAY, weight: 600, fill: C.onCobalt })}
${lines(84, 398, ['Read-only until you turn writes on. Production changes', 'wait for your OK. Open source, with 116 tools.'], { size: 22, lh: 33, fill: C.onCobaltSoft })}
${confirmWindow(84, 486, (s - 168) / 640)}
<text x="84" y="${s - 64}" font-family="${SANS}" font-weight="600" font-size="20" fill="${C.onCobalt}">${URL}</text>`;
  return svg(s, s, body);
}

function banner(w, h) {
  const body = `
${lockup(64, 52, 44)}
${lines(62, 176, ['Put your AI assistant', 'to work in ServiceNow.'], { size: 44, lh: 50, family: DISPLAY, weight: 600, fill: C.onCobalt })}
<text x="64" y="274" font-family="${SANS}" font-size="17" fill="${C.onCobaltSoft}">Open-source MCP server. Read-only until you turn writes on.</text>
${confirmWindow(w - 64 - 560, 24, 560 / 640)}`;
  return svg(w, h, body);
}

// LinkedIn profile cover: the photo covers the lower left, so content starts right of it.
function cover(w, h) {
  const x = 470;
  const body = `
${lockup(x, 70, 40)}
${lines(x - 2, 186, ['Put your AI assistant', 'to work in ServiceNow.'], { size: 46, lh: 52, family: DISPLAY, weight: 600, fill: C.onCobalt })}
<text x="${x}" y="292" font-family="${SANS}" font-size="17" fill="${C.onCobaltSoft}">Open-source MCP server. Read-only until you turn writes on.</text>
<text x="${x}" y="324" font-family="${SANS}" font-weight="600" font-size="16" fill="${C.onCobalt}">${URL}</text>
${confirmWindow(w - 60 - 540, 36, 540 / 640)}`;
  return svg(w, h, body);
}

function markOnly(s) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 64 64">
<title>switchboard</title>
${markShape()}
</svg>
`;
}

const files = {
  'github-social-preview.svg': landscape(1280, 640),
  'readme-banner.svg': banner(1280, 320),
  'linkedin-post-landscape.svg': landscape(1200, 627),
  'linkedin-post-square.svg': square(1080),
  'linkedin-cover.svg': cover(1584, 396),
  'mark.svg': markOnly(512),
};
for (const [name, content] of Object.entries(files)) {
  writeFileSync(join(OUT, name), content);
}
