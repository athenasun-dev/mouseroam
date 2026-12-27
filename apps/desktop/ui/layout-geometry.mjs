// SPDX-License-Identifier: MPL-2.0
import { t } from './i18n.mjs';
export function validScreens(screens) {
  return Array.isArray(screens) && screens.length > 0 && screens.length <= 8
    && screens.every((screen) => Array.isArray(screen) && screen.length === 4
      && screen.every((value) => Number.isInteger(value) && Math.abs(value) <= 32_768)
      && screen[2] > 0 && screen[3] > 0);
}

export function screenBounds(screens) {
  const left = Math.min(...screens.map(([x]) => x));
  const top = Math.min(...screens.map(([, y]) => y));
  const right = Math.max(...screens.map(([x, , width]) => x + width));
  const bottom = Math.max(...screens.map(([, y, , height]) => y + height));
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function boundaryCenter(screens, axis, boundary, leading) {
  // The first display is the system's primary display. Use it whenever it touches this boundary.
  const monitor = screens.find((screen) => screen[axis] + (leading ? 0 : screen[axis + 2]) === boundary);
  const across = 1 - axis;
  return monitor[across] + monitor[across + 2] / 2;
}

// Move the other device as a group while aligning the screens that actually touch by default.
export function screenPlacement(local, peer, edge, offset = 0, centerContact = false) {
  const a = screenBounds(local);
  const b = screenBounds(peer);
  const horizontal = edge === 'left' || edge === 'right';
  const leading = edge === 'left' || edge === 'up';
  const localBoundary = horizontal ? (leading ? a.left : a.right) : (leading ? a.top : a.bottom);
  const peerBoundary = horizontal ? (leading ? b.right : b.left) : (leading ? b.bottom : b.top);
  if (centerContact && (offset === 0 || matchedContact(local, peer, edge, centerContact))) {
    const axis = horizontal ? 0 : 1;
    const along = Math.trunc(boundaryCenter(local, axis, localBoundary, leading)
      - boundaryCenter(peer, axis, peerBoundary, !leading)) + offset;
    const between = localBoundary - peerBoundary;
    return horizontal ? [between, along] : [along, between];
  }
  const centeredX = a.left - b.left + Math.trunc((a.width - b.width) / 2);
  const centeredY = a.top - b.top + Math.trunc((a.height - b.height) / 2);
  return {
    left: [a.left - b.right, centeredY + offset],
    right: [a.right - b.left, centeredY + offset],
    up: [centeredX + offset, a.top - b.bottom],
    down: [centeredX + offset, a.bottom - b.top],
  }[edge];
}

// Different pixel densities do not imply different physical sizes. Only
// infer equal size for a single, unambiguous pair in automatic alignment.
function matchedContact(local, peer, edge, centerContact) {
  if (!centerContact) return;
  const axis = edge === 'left' || edge === 'right' ? 0 : 1;
  const leading = edge === 'left' || edge === 'up';
  function outer(screens, first) {
    const border = r => r[axis] + (first ? 0 : r[axis+2]);
    const limit = (first ? Math.min : Math.max)(...screens.map(border));
    const touching = screens.filter(r => border(r) === limit);
    return touching.length === 1 ? touching[0] : undefined;
  }
  const source = outer(local, leading), destination = outer(peer, !leading);
  if (!source || !destination || source[2]*destination[3] !== source[3]*destination[2]) return;
  return { source, destination, span: 1-axis };
}

export function dragOffset(edge, previousEdge, previousOffset, dx, dy, scale) {
  // Changing sides snaps the contacting monitors, never their bounding boxes.
  if (edge !== previousEdge) return 0;
  const movement = edge === 'left' || edge === 'right' ? dy : dx;
  const distance = previousOffset * scale + movement;
  return Math.abs(distance) < 14 ? 0 : Math.round(distance / scale);
}

export function previewScreens(local, peer, edge, offset, centerContact) {
  const match = matchedContact(local, peer, edge, centerContact);
  if (!match) return [local, peer];
  const {source, destination} = match;
  const width = Math.min(source[2], destination[2]);
  // Transform endpoints together so adjacent displays keep shared borders.
  const resize = (screens, anchor) => width === anchor[2] ? screens : screens.map(([x,y,w,h]) => {
    const scale = n => Math.round(n*width/anchor[2]);
    return [scale(x),scale(y),scale(x+w)-scale(x),scale(y+h)-scale(y)];
  });
  return [resize(local,source),resize(peer,destination)];
}

export function screenSeams(local, peer, edge, offset = 0, centerContact = false) {
  const match = matchedContact(local, peer, edge, centerContact);
  if (match) {
    // Both native adapters already exchange a normalized 0...10000 position.
    const {source, destination, span} = match;
    // Offsets are expressed in the same units as the scaled preview.
    const size = source[span+2];
    const common = Math.min(size,destination[span+2]);
    if (Math.abs(offset) >= common) return [];
    const inset = Math.round(Math.abs(offset)*size/common);
    const start = source[span] + (offset > 0 ? inset : 0);
    const end = source[span]+size - (offset < 0 ? inset : 0);
    return [{source, destination, start, end}];
  }
  const [dx, dy] = screenPlacement(local, peer, edge, offset, centerContact);
  const horizontal = edge === 'left' || edge === 'right';
  const reverse = edge === 'left' || edge === 'up';
  const span = horizontal ? 1 : 0;
  const primary = horizontal ? 0 : 1;
  const shift = horizontal ? dy : dx;
  const separation = horizontal ? dx : dy;
  const seams = [];
  for (const source of local) for (const destination of peer) {
    const sourceBorder = source[primary] + (reverse ? 0 : source[primary + 2]);
    const targetBorder = destination[primary] + (reverse ? destination[primary + 2] : 0) + separation;
    if (sourceBorder !== targetBorder) continue;
    const start = Math.max(source[span], destination[span] + shift);
    const end = Math.min(source[span] + source[span + 2], destination[span] + shift + destination[span + 2]);
    if (start < end) seams.push({ source, destination, start, end, shift });
  }
  return seams.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function nativeScreenSpans(local, peer, edge, offset, centerContact) {
  const seams = screenSeams(local, peer, edge, offset, centerContact);
  if (!seams.length) return `layout-spans ${edge} 0 0`;
  const fields = seams.flatMap(({ source, start, end }) => [...source, start, end]);
  return ['layout-spans', edge, seams[0].start, Math.max(...seams.map(({ end }) => end)), ...fields].join(' ');
}

// Compute in physical pixels. Only snap actual monitor edges, not the empty
// corners of a multi-monitor bounding box.
export function snapOrigin(device, devices, origin, scale) {
  const others = devices.filter(d => d.id !== device.id)
    .flatMap(d => d.screens.map(([x,y,w,h]) => [x+d.origin[0], y+d.origin[1], w,h]));
  let best, score = Infinity;
  for (const a of device.screens) for (const b of others) for (const axis of [0,1]) {
    const span = 1-axis;
    const aligned = [b[span]-a[span], b[span]+b[span+2]-a[span]-a[span+2],
      Math.round(b[span]+b[span+2]/2-a[span]-a[span+2]/2)];
    const near = aligned.sort((x,y) => Math.abs(x-origin[span])-Math.abs(y-origin[span]))[0];
    for (const edge of [b[axis]-a[axis]-a[axis+2], b[axis]+b[axis+2]-a[axis]]) {
      const distance = Math.abs(edge-origin[axis])*scale;
      if (distance > 28) continue;
      const candidate = [...origin];
      candidate[axis] = edge;
      if (Math.abs(near-origin[span])*scale <= 14) candidate[span] = near;
      const start = candidate[span]+a[span];
      if (start >= b[span]+b[span+2] || start+a[span+2] <= b[span]) continue;
      if (distance >= score || overlaps(device, others, candidate)) continue;
      best = candidate;
      score = distance;
    }
  }
  return best ?? (overlaps(device,others,origin) ? null : origin);
}

function overlaps(device, others, [dx,dy]) {
  return device.screens.some(([x,y,w,h]) => others.some(([a,b,c,d]) =>
    x+dx<a+c && x+dx+w>a && y+dy<b+d && y+dy+h>b));
}

// Logical rectangles drive input. Physical mirror followers only affect the artwork.
export function displayInfo(screens, value) {
  if (!validScreens(screens) || !Number.isInteger(value?.builtin) || value.builtin < -1
      || value.builtin >= screens.length || !Array.isArray(value.mirrors)
      || value.mirrors.length !== screens.length
      || !value.mirrors.every(n=>Number.isInteger(n) && n>=1 && n<=8)) return undefined;
  return { builtin:value.builtin, mirrors:[...value.mirrors] };
}

export function workstation(screens, form, info) {
  const data = displayInfo(screens, info);
  const portable = form==='book' || form==='laptop';
  const builtin = data?.builtin ?? (portable ? 0 : -1);
  const mirrored = data?.mirrors.some(n=>n>1);
  const closed = portable && !!data && builtin===-1 && !mirrored;
  const mode = screens.length>1 ? screens.length===2
    ? mirrored?t('双屏混合'):t('双屏扩展')
    : mirrored?t('{0} 屏混合',screens.length):t('{0} 屏扩展',screens.length)
    : mirrored ? (data.mirrors[0]===2?t('双屏镜像'):t('{0} 屏镜像',data.mirrors[0])) : closed?t('仅外接屏'):'';
  const tiles = screens.map(([x,y,w,h],i)=>({
    x,y,w,h, mirror:data?.mirrors[i]>1,
    art:i===builtin ? (form==='book' || form==='mini'?'book':'laptop')
      : i===0 && !portable && builtin<0 && !mirrored ? form : 'monitor'
  }));
  return {mode,closed,tiles};
}
