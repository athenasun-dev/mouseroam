// SPDX-License-Identifier: MPL-2.0
// Native and wire representation: UTF-8 text, optionally NUL + HTML fragment + NUL + ASCII RTF.
// Never pass arbitrary source markup through to a native application.
export const maxPlainBytes = 16 * 1024;
export const maxBundleBytes = 64 * 1024;
const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
const tags = new Set('p div span b strong i em u s sub sup br code pre h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tr th td a blockquote'.split(' '));
const style = /^(?:color:\s*(?:#[0-9a-f]{3,8}|[a-z]{1,16}|rgb\([\d, ]{5,20}\))|font-weight:\s*(?:bold|[1-9]00)|font-style:\s*italic|text-decoration:\s*(?:underline|line-through)|font-size:\s*\d{1,3}(?:px|pt))$/i;

function safeFragment(source) {
  if (/^Version:/i.test(source)) {
    const start = /^StartFragment:\s*(\d+)/mi.exec(source);
    const end = /^EndFragment:\s*(\d+)/mi.exec(source);
    if (!start || !end || +end[1] > Buffer.byteLength(source)) return '';
    source = decoder.decode(Buffer.from(source).subarray(+start[1], +end[1]));
  }
  if (/<\s*(?:script|style|object|iframe|svg|math|img|embed|link|form|video|audio)\b/i.test(source)) return '';
  const output = [];
  for (const token of source.match(/[^<]+|<[^<>]*>|</g) ?? []) {
    if (!token.startsWith('<')) { output.push(token); continue; }
    const match = /^<(\/?)([a-z0-9]+)\b([^<>]*)>$/i.exec(token);
    if (!match) continue;
    const tag = match[2].toLowerCase();
    if (!tags.has(tag)) continue;
    if (match[1]) { output.push('</' + tag + '>'); continue; }
    let attrs = '';
    const css = /\sstyle\s*=\s*(["'])(.*?)\1/i.exec(match[3])?.[2];
    const rules = css?.split(';').map(v => v.trim()).filter(v => style.test(v));
    if (rules?.length) attrs += ' style="' + rules.join(';') + '"';
    const href = /\shref\s*=\s*(["'])(https?:\/\/[^\s"'<>\\]+)\1/i.exec(match[3])?.[2];
    if (tag === 'a' && href) attrs += ' href="' + href + '"';
    output.push('<' + tag + attrs + '>');
  }
  return output.join('');
}

// Accept only a limited set of formatting controls. Unknown destinations fall back to text.
const controls = new Set(('rtf ansi ansicpg deff deflang fonttbl colortbl f fnil froman fswiss fmodern fcharset ' +
  'red green blue viewkind uc u pard plain par line tab b i ul ulnone strike cf highlight fs lang ' +
  'ql qc qr qj li ri fi sa sb sl slmult tx keep keepn widctlpar').split(' '));
function safeRtf(source) {
  if (!source.startsWith('{\\rtf1') || /[^\x20-\x7e\r\n\t]/.test(source)) return '';
  let depth = 0;
  const token = /\\([a-z]+)(-?\d{1,7})? ?|\\(?:[{}\\~_-]|'[a-f0-9]{2})|[{}]|[^{}\\]+/iy;
  for (let index = 0; index < source.length;) {
    const part = token.exec(source);
    if (!part || (part[1] && !controls.has(part[1]))) return '';
    if (part[0] === '{' && ++depth > 64) return '';
    if (part[0] === '}' && --depth === 0) return source.slice(token.lastIndex).trim() ? '' : source;
    index = token.lastIndex;
  }
  return '';
}

export function plainPart(bytes) {
  const separator = bytes.indexOf(0);
  return separator < 0 ? bytes : bytes.subarray(0, separator);
}

export function normalizeText(bytes, rich = true) {
  const plain = plainPart(bytes);
  if (!plain.length || plain.length > maxPlainBytes) return;
  try { decoder.decode(plain); } catch { return; }
  if (plain.length === bytes.length) return plain;
  const tail = bytes.subarray(plain.length + 1);
  const separator = tail.indexOf(0);
  if (separator < 0 || tail.includes(0, separator + 1)) return;
  if (!rich || bytes.length > maxBundleBytes) return plain;
  let html = '', rtf = '';
  try { html = safeFragment(decoder.decode(tail.subarray(0, separator))); } catch {}
  try { rtf = safeRtf(decoder.decode(tail.subarray(separator + 1))); } catch {}
  if (!html && !rtf) return plain;
  const bundle = Buffer.concat([plain, Buffer.from('\0' + html + '\0' + rtf)]);
  return bundle.length <= maxBundleBytes ? bundle : plain;
}
