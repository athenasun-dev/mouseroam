// SPDX-License-Identifier: MPL-2.0
// Build-time only. Never rasterize or read the brand source in an input callback.
import { createCanvas, loadImage, Path2D } from '@napi-rs/canvas';
import { existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const brand = new URL('../../../brand/mouseroam-on-duty-v1.png', import.meta.url);
const tile = 192;
// The order and asset names are shared by the native input adapters.
const styles = ['black','orangeWhite','shorthair','siamese','oddWhite','tuxedo','ragdoll','bengal','lihua','ring'];
const hasBrand = () => process.env.MOUSEROAM_ICON !== 'fallback' && existsSync(brand);
const unit = x => Math.max(0, Math.min(1, x));
function ease(t, start, duration) {
  const p = unit((t - start) / duration);
  return p * p * (3 - 2 * p);
}

// Anchor the approved artwork at the arrow tip. The operating system keeps
// drawing its normal cursor and retains the click target throughout the effect.
const cat = new Path2D('M325 552 Q332 518 372 500 C375 443 423 385 477 339 Q482 334 486 325 C534 205 556 171 590 178 C623 182 658 238 688 278 Q693 284 703 285 Q779 296 848 339 Q854 342 861 339 C948 299 978 298 999 326 C1026 367 991 458 980 495 C977 504 982 512 986 543 C1001 636 966 705 917 742 L905 737 Q888 782 849 772 Q831 771 827 751 C812 769 779 762 772 734 C754 747 718 738 727 695 L490 607 Q480 628 452 628 Q431 627 425 606 C406 628 372 614 372 591 C352 605 326 589 330 561 Z');
const arrow = new Path2D('M212 582 Q202 535 248 532 Q263 530 328 552 L504 601 L730 685 L911 740 C956 756 946 809 904 817 Q774 833 674 849 Q660 853 667 866 L759 979 Q782 1009 751 1030 L651 1097 Q626 1108 608 1084 L478 900 Q470 890 463 901 L390 996 Q360 1021 343 984 Z');
const belowPaws = new Path2D('M194 510 L329 550 C326 617 357 623 489 644 L501 601 L722 686 C703 766 851 833 902 747 L950 758 L996 1120 L191 1120 Z');
const smile = new Path2D('M517 522 Q568 480 617 522 M723 522 Q772 480 823 522');

export function motionAt(t) {
  const fade = ease(t, 800, 400);
  const rise = 1 - (1 - unit(t / 134)) ** 3;
  const spring = Math.sin(Math.PI * unit(t / 200));
  return {
    opacity: ease(t, 0, 65) * (1 - fade),
    scale: .53 + .47 * rise + .066 * spring - .52 * fade,
    peek: .28 * (1 - rise) - .09 * spring + .16 * fade,
    blink: ease(t, 436, 62) - ease(t, 510, 79),
    // Tile 18 is the still used by both platforms for reduced motion.
    ring: .76 * ease(t, 0, 42) * (1 - ease(t, 42, 258)),
    radius: .3 + .75 * (1 - (1 - unit(t / 382)) ** 2),
  };
}

// One cool-white rim for the stand-alone locator and all nine coats.
// Work in points; the 2× tile transform also scales the blur.
function drawHalo(ctx, radius) {
  const expansion = unit((radius - 11) / 20);
  const glow = ctx.createRadialGradient(0,0,0,0,0,radius);
  glow.addColorStop(.62,'rgba(255,255,255,0)');
  glow.addColorStop(.86,'rgba(255,255,255,.035)');
  glow.addColorStop(1,'rgba(255,255,255,.12)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(0,0,radius,0,2*Math.PI);
  ctx.fill();

  ctx.save();
  ctx.filter = 'blur(0.72px)';
  ctx.lineWidth = 3.2 - 1.1 * expansion;
  ctx.strokeStyle = 'rgba(34,48,66,.31)';
  ctx.beginPath();
  ctx.arc(0,.35,radius,0,2*Math.PI);
  ctx.stroke();
  ctx.restore();

  const light = ctx.createLinearGradient(-.64*radius,-radius,.64*radius,radius);
  light.addColorStop(0,'rgba(255,255,255,.96)');
  light.addColorStop(.64,'rgba(248,252,255,.76)');
  light.addColorStop(1,'rgba(255,255,255,.87)');
  ctx.strokeStyle = light;
  ctx.lineWidth = 1.55 - .7 * expansion;
  ctx.beginPath();
  ctx.arc(0,0,radius,0,2*Math.PI);
  ctx.stroke();
}

// Miniatures of the desktop coats, drawn in the plane of the two eyes.
// Broad markings remain legible on a ~40 pt head without loading a pet
// renderer in the input process. Match pet-render.mjs and kurocat-spec.js.
const milk = '#fff9ef';
const coats = {
  orangeWhite: { fur:'#e3a05e', iris:'#cafa31', blaze:true, stripe:'#a45c27', paw:milk },
  shorthair:   { fur:'#c2c5c1', iris:'#cafa31', blaze:true, stripe:'#444953', paw:milk },
  siamese:     { fur:'#f6efe4', iris:'#cafa31', ear:'#35261f', inner:'#846251', paw:'#35261f' },
  oddWhite:    { fur:'#fffcf6', iris:'#68beed', rightIris:'#f5b83f' },
  tuxedo:      { fur:'#1f2024', iris:'#e7be45', blaze:true, inner:'#675058', paw:milk },
  ragdoll:     { fur:'#f7f1e7', iris:'#89c8f0', ear:'#5d483c', inner:'#d6b7ae', paw:milk },
  bengal:      { fur:'#dd9148', iris:'#5ed49c', stripe:'#713715', inner:'#ae6042', paw:'#f1bf79' },
  lihua:       { fur:'#9d8876', iris:'#b6cf67', stripe:'#49362c', inner:'#bd8779', paw:'#ccb396' },
};
const head = new Path2D('M-294 143 Q-334 18 -254 -108 Q-244 -208 -221 -290 Q-207 -332 -166 -300 L-69 -216 Q0 -227 69 -216 L166 -300 Q207 -332 221 -290 Q244 -208 254 -108 Q334 18 294 143 Z');
const paw = new Path2D('M-85 0 C-85 -96 85 -96 85 0 C85 37 54 54 29 33 Q0 62 -29 33 C-54 54 -85 37 -85 0 Z');
const ear = new Path2D('M86 -209 L242 -355 L284 -90 Q224 -169 86 -209');
const innerEar = new Path2D('M137 -198 Q174 -239 190 -252 Q201 -257 209 -157 Z');
const mask = new Path2D('M30 -245 C27 -100 43 -20 83 36 Q170 117 330 49 L306 -227 Z');
const blaze = new Path2D('M-316 160 Q-100 70 -62 26 Q-30 -6 0 -142 Q30 -6 62 26 Q100 70 316 160 Z');
const stripe = new Path2D('M-24 -226 Q-10 -124 0 -100 Q10 -124 24 -226');
const temple = new Path2D('M-133 -220 Q-102 -119 -74 -104 L-86 -227');
const cheek = new Path2D('M305 -60 L208 -26 L314 -11 M310 3 L209 26 L304 50');
const toes = new Path2D('M-29 33 Q-36 24 -32 5 M29 33 Q36 24 32 5');
const lids = new Path2D('M-163 8 Q-106 -43 -49 8 M49 8 Q106 -43 163 8');

function drawCoat(ctx, style, blink) {
  const spec = coats[style];
  const ink = '#302832';
  const fill = (path,color) => { ctx.fillStyle = color; ctx.fill(path); };
  const stroke = (path,color,width) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke(path);
  };
  const circle = (x,y,r,color) => {
    ctx.beginPath();
    ctx.arc(x,y,r,0,Math.PI*2);
    ctx.fillStyle = color;
    ctx.fill();
  };
  ctx.translate(670,516);
  ctx.rotate(Math.PI / 9);
  ctx.lineCap = 'round';
  stroke(head,'white',45);
  ctx.save();
  ctx.clip(head);
  fill(head,spec.fur);
  if (spec.blaze) fill(blaze,milk);
  if (spec.stripe) fill(stripe,spec.stripe);
  if (style === 'siamese') {
    ctx.save();
    ctx.scale(1,.65);
    const shading = ctx.createRadialGradient(0,0,114,0,0,276);
    shading.addColorStop(0,'#35261f');
    shading.addColorStop(.56,'#6a5041');
    shading.addColorStop(1,spec.fur);
    circle(0,0,276,shading);
    ctx.restore();
  }
  for (const side of [-1,1]) {
    ctx.save();
    ctx.scale(side,1);
    if (style === 'ragdoll') fill(mask,'#654f42');
    if (spec.ear) fill(ear,spec.ear);
    fill(innerEar,spec.inner || '#eaa199');
    if (spec.stripe) {
      fill(temple,spec.stripe);
      if (style === 'bengal') {
        for (const [x,y,r] of [[153,-121,25],[218,-80,23],[245,-12,30],[222,50,19]]) {
          circle(x,y,r,spec.stripe);
          circle(x-3,y-2,r*.43,'#f6b96d');
        }
      } else fill(cheek,spec.stripe);
    }
    ctx.restore();
  }
  ctx.restore();
  stroke(head,ink,17);
  if (blink > .86) {
    stroke(lids,style === 'siamese' || style === 'tuxedo' || style === 'ragdoll' ? spec.iris : ink,19);
  } else {
    ctx.save();
    ctx.scale(1,1-blink);
    for (const x of [-106,106]) {
      circle(x,0,86,'#292332');
      circle(x,0,76,x > 0 && spec.rightIris ? spec.rightIris : spec.iris);
      circle(x-16,4,50,'#17151a');
      circle(x-35,-19,13,'#fff');
    }
    ctx.restore();
  }
  for (const side of [-1,1]) {
    ctx.save();
    ctx.translate(side * 209,141);
    stroke(paw,'white',38);
    stroke(paw,ink,20);
    fill(paw,spec.paw || spec.fur);
    stroke(toes,style === 'siamese' ? '#a18779' : '#806658',10);
    ctx.restore();
  }
}

function drawMo(ctx, logo, frame, style) {
  ctx.save();
  const scale = 78 / 1254 * frame.scale;
  ctx.scale(scale, scale);
  ctx.translate(-218,-546);
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 30;
  ctx.stroke(arrow);
  const gradient = ctx.createLinearGradient(212,532,800,1040);
  gradient.addColorStop(0,'#96a4ff');
  gradient.addColorStop(.5,'#6578f7');
  gradient.addColorStop(1,'#4051e2');
  ctx.fillStyle = gradient;
  ctx.fill(arrow);
  ctx.save();
  ctx.clip(arrow);
  ctx.clip(belowPaws);
  ctx.drawImage(logo,0,0,1254,1254);
  ctx.restore();

  ctx.translate(610,662);
  ctx.rotate(frame.peek * 16 * Math.PI / 180);
  ctx.scale(1 - frame.peek, 1 - frame.peek);
  ctx.translate(-610,-662);
  if (style !== 'black') {
    drawCoat(ctx,style,frame.blink);
    ctx.restore();
    return;
  }
  ctx.lineWidth = 29;
  ctx.stroke(cat);
  ctx.clip(cat);
  ctx.drawImage(logo,0,0,1254,1254);
  if (frame.blink > 0) {
    ctx.beginPath();
    for (const [x,y] of [[574,481],[766,551]]) {
      ctx.moveTo(x + 84,y);
      ctx.arc(x,y,84,0,2*Math.PI);
    }
    ctx.clip();
    ctx.translate(670,516);
    ctx.rotate(Math.PI / 9);
    ctx.translate(-670,-516);
    ctx.fillStyle = '#181719';
    ctx.fillRect(458,327 + 90 * frame.blink,425,100);
    ctx.fillRect(458,605 - 90 * frame.blink,425,100);
    ctx.globalAlpha = ease(frame.blink,.74,.26);
    ctx.strokeStyle = '#fff776';
    ctx.lineWidth = 17;
    ctx.lineCap = 'round';
    ctx.stroke(smile);
  }
  ctx.restore();
}

export async function renderLocator(useBrand = hasBrand(), style = 'black') {
  if (!styles.includes(style)) throw Error('Unknown cursor locator style');
  const logo = useBrand && style !== 'ring' ? await loadImage(brand) : null;
  const atlas = createCanvas(8 * tile, 9 * tile);
  const surface = createCanvas(tile,tile);
  const ctx = surface.getContext('2d');
  const out = atlas.getContext('2d');
  for (let i = 0; i < 72; i++) {
    const frame = motionAt(i * 1000 / 60);
    const x = (i % 8) * tile, y = Math.floor(i / 8) * tile;
    ctx.clearRect(0,0,tile,tile);
    ctx.save();
    ctx.scale(2,2);
    ctx.translate(36,40);
    // The stand-alone ripple gets 72 × 10 ms. Native playback controls its
    // opacity even in reduced motion, which holds the radius at tile 18.
    // Tile 0 has ink only for this ripple, including brand-free builds.
    if (frame.ring > 0 || !logo) {
      const radius = logo ? 32 * frame.radius : 11 + 20 * (1 - (1 - i / 72) ** 3);
      drawHalo(ctx,radius);
      out.globalAlpha = logo ? frame.ring : 1;
      out.drawImage(surface,x,y);
    }
    ctx.restore();
    if (logo && frame.opacity > 0) {
      ctx.clearRect(0,0,tile,tile);
      ctx.save();
      ctx.scale(2,2);
      ctx.translate(36,40);
      ctx.imageSmoothingQuality = 'high';
      drawMo(ctx,logo,frame,style);
      ctx.restore();
      out.globalAlpha = frame.opacity;
      out.drawImage(surface,x,y);
    }
  }
  return atlas;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  if (!['macos','windows','--hash','--hashes'].includes(mode)) throw Error('Expected macos, windows, --hash or --hashes');
  const useBrand = hasBrand();
  const hashes = {};
  let fallback;
  for (const style of mode === '--hash' ? ['black'] : styles) {
    const file = style === 'black' ? 'CursorLocator.png' : 'CursorLocator-' + style + '.png';
    const png = fallback ?? (await renderLocator(useBrand,style)).toBuffer('image/png');
    if (!useBrand) fallback = png;
    if (mode.startsWith('--hash')) hashes[file] = createHash('sha256').update(png).digest('hex');
    else writeFileSync(new URL('../target/' + mode + '/' + file, import.meta.url), png);
  }
  if (mode === '--hash') console.log(hashes['CursorLocator.png']);
  if (mode === '--hashes') console.log(JSON.stringify(hashes));
}
