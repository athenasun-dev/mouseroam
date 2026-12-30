import { readFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { crc32, createDeflate, constants } from 'node:zlib';
import vm from 'node:vm';
import { createCanvas, Path2D } from '@napi-rs/canvas';

const world = {};
const sandbox = vm.createContext({ window: world, Path2D });
for (const file of ['kurocat-spec.js', 'kurocat-renderer.js']) {
  vm.runInContext(readFileSync(new URL(file, import.meta.url), 'utf8'), sandbox, { filename: file });
}
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const reduce = { matches: false };
// Input and scene adapter for the unmodified KuroCat browser renderer.
// Based on homepage/pet/web-pet.js (MIT, copyright 2026 chanke17).
const kuro = world.KuroRenderer;
const skins = new Map(world.KuroSpec.OFFICIAL_TEMPLATES.map(({ id, fallback }) => [
  id, world.KuroSpec.resolveSkin(fallback),
]));
skins.set('black', world.KuroSpec.resolveSkin(JSON.parse(readFileSync(new URL('./kurocat-black.json', import.meta.url), 'utf8'))));
const { EXTRA_PRESETS, resolveSkin, makeTabbyForeheadMarks, makeTailRingMarks, makeArmRingMarks } = world.KuroSpec;
for (const { id, spec } of EXTRA_PRESETS) {
  if (id === 'tuxedo' || id === 'ragdoll') skins.set(id, resolveSkin(spec));
}

// Additional coats use the same head coordinates and moving limbs as the built-in skins.
function addCoat(id, name, body, stripes, palette, marks) {
  skins.set(id, resolveSkin({
    formatVersion: 1, name, headSurface: 'dome', idleLegs: 'chest',
    shape: { build: 'standard', pawStagger: 0 },
    palette: {
      body, legs: body, paws: body, earOuter: body, tail: body, stripes,
      earInner: '#E9ADA4', nose: '#DD8F8A', mouth: '#76534E', whiskers: '#766657AA',
      ...palette,
    },
    marks,
  }));
}
addCoat('oddWhite', '异瞳白猫', '#FFFCF6', '#DACFC9', {
  irisLeft: '#68BEED', irisRight: '#F5B83F', bodyShade: '#E6E2DF',
  belly: '#FFFFFF', outline: '#AA9D9680', crease: '#AE9D9675',
}, []);

const ink = '#49362C';
addCoat('lihua', '狸花猫', '#9D8876', ink, {
  iris: '#B6CF67', earInner: '#BD8779', belly: '#DECAB1', tailTip: ink, paws: '#CCB396',
}, [
  ...makeTabbyForeheadMarks(ink, .95).map(mark => ({ ...mark, width: mark.width * 1.55 })),
  ...makeTailRingMarks(ink, .9), ...makeArmRingMarks(ink, .8, 3, 5),
]);

const cocoa = '#713715';
const rosettes = [-1, 1].flatMap(side =>
  [[17,-24,3], [28,-18,4], [36,-9,2.6], [34,6,3.8], [28,13,2.3]].map(([x,y,r]) => ({
    space: 'head', kind: 'stroke', color: cocoa, width: 2.5,
    points: [[-1,0],[-.5,-.8],[.6,-1],[1,.3],[.2,.8],[-.6,.6]]
      .map(([u,v]) => [side * (x + u*r), y + v*r]),
  })));
addCoat('bengal', '豹猫', '#DD9148', cocoa, {
  iris: '#5ED49C', belly: '#FFE3B1', paws: '#F1BF79', tailTip: cocoa, earInner: '#AE6042',
}, [
  ...makeTabbyForeheadMarks(cocoa, .85).slice(0,3), ...rosettes,
  ...makeTailRingMarks(cocoa, .85), ...makeArmRingMarks(cocoa, .75, 2, 3),
]);

const keyOrigins = {
  Escape:'0_0', Backquote:'0_0', Minus:'0_11', Equal:'0_12', Backspace:'0_13',
  Tab:'1_0', BracketLeft:'1_11', BracketRight:'1_12', Backslash:'1_13',
  CapsLock:'2_0', Semicolon:'2_10', Quote:'2_11', Enter:'2_12', NumpadEnter:'2_12',
  ShiftLeft:'3_0', Comma:'3_8', Period:'3_9', Slash:'3_10', ShiftRight:'3_11', ArrowUp:'3_12',
  ControlLeft:'4_0', ControlRight:'4_0', AltLeft:'4_1', MetaLeft:'4_2', Space:'4_3',
  MetaRight:'4_4', AltRight:'4_5', ArrowLeft:'4_6', ArrowDown:'4_7', ArrowRight:'4_8',
};
const capsById = new Map(kuro.KEYCAPS.map(cap => [cap.id,cap]));
const rowLetters = ['QWERTYUIOP','ASDFGHJKL','ZXCVBNM'];
for (const [i,letter] of Array.from('1234567890').entries()) keyOrigins['Digit'+letter] = '0_'+(i+1);
for (const [row,letters] of rowLetters.entries()) for (const [i,letter] of Array.from(letters).entries()) keyOrigins['Key'+letter] = (row+1)+'_'+(i+1);

function capFor(event) {
  return capsById.get(keyOrigins[event.code]) ?? (event.key?.length === 1
    ? kuro.KEYCAPS.find(cap => cap.legend === event.key.toUpperCase()) : undefined);
}

function spring(model, key, target, dt, stiffness, damping) {
  const state = model.state;
  let speed = model.velocity[key] || 0;
  let position = state[key];
  const step = dt / 2;
  for (let i=0; i<2; i++) {
    speed += (stiffness * (target-position)-damping*speed)*step;
    position += speed*step;
  }
  state[key] = position;
  model.velocity[key] = speed;
}
function keyPoint(cap) {
  return kuro.screenQuadPoint(1-(cap.xUnits+cap.widthUnits*.5),1-(cap.row+.5)/5);
}
function mouseClick(model,button,now) {
  kuro.triggerMouseClick(model.state,model.skin,button===2);
  model.lastClick=now;
}
function renderOfficial(model, input, dt, now, blink, lifted, frown) {
  const {state,ctx} = model;
  state.time += dt;
  state.tailPhase += dt*2.9;
  const mix = Math.min(1,dt*9);
  const lerp = (a,b) => a+(b-a)*mix;
  const yaw = model.lookX;
  const pitch = model.lookY;
  const caps = [...new Map(input.caps.map(cap=>[cap.id,cap])).values()];
  const typing = caps.length > 0 || now-model.lastKey < 200;
  const clicking = input.mouse.size > 0 || now-model.lastClick < 240;

  // Preserve a held key at full glow and let released keys decay as in the upstream demo.
  for (const key of Object.keys(state.keyGlow)) {
    const held = caps.some(cap=>cap.id===key);
    state.keyGlow[key] = held ? 1 : Math.max(0,state.keyGlow[key]-dt*3.8);
    if (state.keyGlow[key] <= .01) delete state.keyGlow[key];
  }
  for(const cap of caps) state.keyGlow[cap.id]=1;
  const left = [];
  const right = [];
  for(const cap of caps.slice(0,2)) {
    const point = keyPoint(cap);
    (point.x < 188 ? left : right).push(point);
  }
  state.mouseOffsetX = lerp(state.mouseOffsetX, yaw*6);
  state.mouseOffsetY = lerp(state.mouseOffsetY, pitch*3);
  if (input.mouse.has(0)) { state.mousePress=1; state.mousePressLeft=1; }
  if (input.mouse.has(2)) { state.mousePress=1; state.mousePressRight=1; }
  if (clicking) {
    state.leftPaw={x:kuro.MOUSE_BASE.x+state.mouseOffsetX,y:kuro.MOUSE_BASE.y+state.mouseOffsetY-2};
    state.leftPawActive=true;
    if (right[0] || left[0]) { state.rightPaw=right[0] || left[0]; state.rightPawActive=true; }
    else if (!typing) state.rightPawActive=false;
  } else if (caps.length) {
    state.leftPawActive = Boolean(left.length || right.length>1);
    state.rightPawActive = Boolean(right.length || left.length>1);
    if (state.leftPawActive) state.leftPaw=left[0] || right[1];
    if (state.rightPawActive) state.rightPaw=right[0] || left[1];
  } else if (!typing) {
    state.leftPawActive=false;
    state.rightPawActive=false;
  }
  if (caps[2]) state.hindFoot=keyPoint(caps[2]);
  if (caps[3]) state.tailTipGoal=keyPoint(caps[3]);
  state.hindFootActive=lerp(state.hindFootActive,caps[2]?1:0);
  state.tailTypingTarget=caps[3]?1:0;
  for (const [hand,rest] of [['leftPaw',kuro.LEFT_PAW_REST],['rightPaw',kuro.RIGHT_PAW_REST]]) {
    if (!state[hand+'Active']) {
      state[hand].x=lerp(state[hand].x,rest.x);
      state[hand].y=lerp(state[hand].y,rest.y);
    }
  }
  // Use the official site's round-eye demo settings rather than modifying the face artwork.
  state.huntLocked=true;
  state.huntIntensity=1;
  state.blinkProgress=blink;
  state.earTwitch=lerp(state.earTwitch,0);
  state.bodySquash=lerp(state.bodySquash,typing?.97:1);
  spring(model,'headYaw',yaw,dt,163,19);
  spring(model,'headPitch',typing?Math.max(pitch,.22):pitch,dt,163,19);
  spring(model,'bodyTilt',yaw*.04,dt,90,14);
  spring(model,'headTilt',state.bodyTilt*.45+state.headYaw*.16-state.headYaw*state.headPitch*.04,dt,130,16);
  spring(model,'eyeGazeX',yaw*.88,dt,290,21);
  spring(model,'eyeGazeY',pitch*.85,dt,290,21);
  if (lifted) {
    state.dragSwingTarget = model.lookX * .65;
    state.dragSwingYTarget = model.lookY * .4;
  }
  if (reduce.matches) {
    state.scruffDrag = lifted ? 1 : 0;
    state.scruffDragVel = 0;
  }
  kuro.stepPhysicsExtras(state, model.skin, lifted ? 'drag' : typing ? 'typing' : 'idle', dt);
  ctx.setTransform(1,0,0,1,0,0);
  // Reuse the fast-typing expression for this draw only. Keep the real
  // typing spring, cooldown, key history and paws entirely independent.
  const face = frown > 0 ? {...state, angerIntensity:Math.max(state.angerIntensity, eased(frown))} : state;
  kuro.drawScene(ctx,model.skin,face,{kbTheme:'classicMilk',eyeTheme:'neonChartreuse',whiteOutline:true,eyeScale:1.14});
}

function paint(ctx, instructions, fill, stroke, width = 1.7) {
  ctx.beginPath();
  for (const [action,...params] of instructions) {
    if (action === 'M') ctx.moveTo(...params);
    else if (action === 'C') ctx.bezierCurveTo(...params);
    else if (action === 'Q') ctx.quadraticCurveTo(...params);
    else if (action === 'L') ctx.lineTo(...params);
    else ctx.closePath();
  }
  ctx.lineCap = ctx.lineJoin = 'round';
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
}
function oval(ctx,x,y,rx,ry,color) {
  ctx.beginPath(); ctx.ellipse(x,y,rx,ry,0,0,2*Math.PI); ctx.fillStyle=color; ctx.fill();
}
function arc(ctx,x,y,r,start,end,color,width) {
  if (end <= start) return;
  ctx.beginPath();
  // Canvas 0.1.100 collapses a complete arc from -π/2 to 3π/2 to zero.
  if (end-start >= Math.PI*2) ctx.arc(x,y,r,0,Math.PI*2);
  else ctx.arc(x,y,r,start,end);
  ctx.strokeStyle=color; ctx.lineWidth=width; ctx.lineCap='round'; ctx.stroke();
}
const blue = '#4275ed';
const muted = '#667b9d';
const green = '#258465';
const red = '#bf504a';
function drawRing(ctx, kind, p, time, only = false) {
  if (kind === 'idle') return;
  const cx = 90, cy = 90, r = only ? 56 : 73;
  const start = -Math.PI / 2, full = Math.PI * 2;
  const color = kind === 'paused' ? muted : kind === 'done' ? green : kind === 'failed' ? red : blue;
  arc(ctx,cx,cy,r,start,start+full,'#f4f7fd',only ? 26 : 7.2);
  arc(ctx,cx,cy,r,start,start+full,'#b9c8e0',only ? 15 : 3);
  if (kind === 'done' || kind === 'failed') {
    arc(ctx,cx,cy,r,start,start+full,kind === 'done' ? '#a6cfc1' : '#e4b4b1',only ? 15 : 3.2);
  } else if (kind === 'preparing') {
    const turn = reduce.matches || only ? 0 : time / 600;
    arc(ctx,cx,cy,r,start + turn,start + turn + 1.05,color,only ? 18 : 4.4);
  } else {
    arc(ctx,cx,cy,r,start,start + full * (kind === 'saving' ? 1 : p),color,only ? 18 : 4.5);
  }
  if (kind === 'saving' && only) {
    oval(ctx,cx,cy,23,23,'#dfe8ff'); oval(ctx,cx,cy,9,9,blue);
  }
  if (['paused','done','failed'].includes(kind)) {
    const x = only ? 126 : 145, y = only ? 126 : 139;
    const s = only ? 1.8 : 1;
    ctx.save(); ctx.translate(x,y); ctx.scale(s,s);
    oval(ctx,0,0,12.3,12.3,'#f8fbff'); oval(ctx,0,0,9.9,9.9,color);
    if (kind === 'paused') {
      paint(ctx,[['M',-2.2,-3.3],['L',-2.2,3.3],['M',2.2,-3.3],['L',2.2,3.3]],null,'#fff',1.8);
    } else if (kind === 'done') {
      paint(ctx,[['M',-4,.1],['L',-1,3],['L',4,-3.2]],null,'#fff',1.9);
    } else {
      paint(ctx,[['M',0,-4],['L',0,.7]],null,'#fff',2);
      oval(ctx,0,3.9,1.1,1.1,'#fff');
    }
    ctx.restore();
  }
}

const actor = createCanvas(384, 341);
const surface = createCanvas(260, 240);
const surfaceCtx = surface.getContext('2d');
// 8-bit RGBA with no row filtering. A fixed scanline buffer belongs to this worker.
const rowBytes = surface.width * 4;
const lines = Buffer.alloc((rowBytes + 1) * surface.height);
function pngChunk(tag, body, chunk = Buffer.allocUnsafe(body.length + 12)) {
  chunk.writeUInt32BE(body.length, 0);
  chunk.write(tag, 4, 4, 'ascii');
  chunk.set(body, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}
const header = Buffer.alloc(13);
header.writeUInt32BE(surface.width);
header.writeUInt32BE(surface.height, 4);
header.set([8, 6], 8);
const prefix = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header)]);
const end = pngChunk('IEND', Buffer.alloc(0));
// One frame at a time (createPetState waits for the reply). Finish each
// independent PNG stream and reset the compressor instead of allocating
// another compression context for every frame.
const encoder = createDeflate({ level: 1, chunkSize: 32768 });
const chunks = [];
encoder.on('data', chunk => chunks.push(chunk));
async function compress(input) {
  await new Promise((resolve, reject) => {
    encoder.once('error', reject);
    encoder.write(input);
    encoder.flush(constants.Z_FINISH, error => {
      encoder.off('error', reject);
      if (error) reject(error);
      else resolve();
    });
  });
  encoder.reset();
  const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  chunks.length = 0;
  return data;
}

// Only use the fast path on a canvas with the expected raw pixel format.
surfaceCtx.fillStyle = '#ff000080';
surfaceCtx.fillRect(0, 0, 1, 1);
let fastPNG = surface.data().readUInt32BE(0) === 0x80000080;
surfaceCtx.clearRect(0, 0, 1, 1);
// Skia exposes premultiplied RGBA. Only edge pixels need conversion to
// straight-alpha PNG. A shared table avoids a full ImageData allocation.
const straight = new Uint8Array(256 * 256);
for (let a = 1; a < 255; a++) {
  for (let c = 0; c <= a; c++) straight[a * 256 + c] = Math.round(c * 255 / a);
}
async function encodeFrame() {
  const pixels = surface.data();
  for (let i = 0; i < surface.height; i++) {
    const start = 1 + i * (rowBytes + 1);
    pixels.copy(lines, start, i * rowBytes, (i + 1) * rowBytes);
    for (let j = start; j < start + rowBytes; j += 4) {
      const a = lines[j + 3];
      if (a === 0 || a === 255) continue;
      const row = a * 256;
      lines[j] = straight[row + lines[j]];
      lines[j+1] = straight[row + lines[j+1]];
      lines[j+2] = straight[row + lines[j+2]];
    }
  }
  const data = await compress(lines);
  const png = Buffer.allocUnsafeSlow(prefix.length + data.length + 12 + end.length);
  const offset = prefix.length;
  png.set(prefix);
  pngChunk('IDAT', data, png.subarray(offset, offset + 12 + data.length));
  png.set(end, png.length - end.length);
  return png;
}

const model = { ctx:actor.getContext('2d'), state:kuro.createDefaultState(), velocity:{},
  lastKey:-1000, lastClick:-1000, lookX:0, lookY:0 };
const held = new Map();
const mouse = new Set();
let lastFrame = 0;
const directKeys = { 40:'Enter',41:'Escape',42:'Backspace',43:'Tab',44:'Space',45:'Minus',46:'Equal',
  47:'BracketLeft',48:'BracketRight',49:'Backslash',51:'Semicolon',52:'Quote',53:'Backquote',
  54:'Comma',55:'Period',56:'Slash',57:'CapsLock',79:'ArrowRight',80:'ArrowLeft',81:'ArrowDown',82:'ArrowUp',
  224:'ControlLeft',225:'ShiftLeft',226:'AltLeft',227:'MetaLeft',228:'ControlRight',229:'ShiftRight',230:'AltRight',231:'MetaRight' };
function inputCode(key) {
  if (key >= 4 && key <= 29) return 'Key'+String.fromCharCode(65+key-4);
  if (key >= 30 && key <= 39) return 'Digit'+((key-29)%10);
  return directKeys[key];
}
function applyInput([kind,key,value], now) {
  if (kind === 'clear') {
    held.clear();
    mouse.clear();
    // Clear the renderer's floating key labels and pressed poses as well.
    model.state = kuro.createDefaultState();
    model.velocity = {};
    model.lastClick = model.lastKey = -1000;
    lastFrame = 0;
    return;
  }
  if (kind === 'key') {
    if (!value) { held.delete(key); return; }
    const code = inputCode(key);
    if (!code) return;
    const cap = capFor({code});
    if (!cap) return;
    held.set(key,cap);
    kuro.triggerKeyTap(model.state,model.skin,cap);
    model.lastKey=now;
  } else if (kind === 'button') {
    if (value) {
      mouse.add(key);
      if (key===1) { model.lastClick=now; model.state.mousePress=1; kuro.spawnBadge(model.state,'MMB',kuro.MOUSE_BASE.x,kuro.MOUSE_BASE.y-16); }
      else mouseClick(model,key,now);
    } else mouse.delete(key);
  } else if (kind === 'wheel') {
    model.lastClick=now;
    model.state.mousePress=.6;
    kuro.spawnBadge(model.state,key>0?'↑':'↓',kuro.MOUSE_BASE.x,kuro.MOUSE_BASE.y-16);
  }
}

const eased = value => value*value*(3-2*value);
function handoffPose(edge, kind, elapsed) {
  const t = clamp(elapsed/560,0,1);
  const isArrival = kind === 'arrival';
  const travel = isArrival ? eased(clamp((t-.48)/.38,0,1)) : eased(clamp((t-.12)/.40,0,1));
  const lift = Math.sin(Math.PI*clamp((t-.12)/.74,0,1));
  const settle = clamp((t-.86)/.14,0,1);
  const edgeVector = {left:[-1,0],right:[1,0],up:[0,-1],down:[0,1]};
  const [x,y] = edgeVector[edge] ?? [1,0];
  const offset = isArrival ? 23*(1-travel) : 23*travel;
  // Both machines observe the committed focus change independently. Crossfade at the seam,
  // with the source visible for the first half and the receiver visible for the second half.
  const alpha = isArrival ? eased(clamp((t-.44)/.12,0,1)) : 1-eased(clamp((t-.46)/.12,0,1));
  return { x:x*offset, y:y*offset-10*lift+Math.sin(Math.PI*settle)*1.9,
    look:x*.78*(isArrival?1-travel:travel), alpha };
}

parentPort.on('message', async ({ view, events, now, motion, gaze, lifted, skin }) => {
  try {
    const ringOnly = view.ringOnly === true;
    reduce.matches = !motion;
    surfaceCtx.resetTransform();
    surfaceCtx.clearRect(0,0,surface.width,surface.height);
    surfaceCtx.save();
    if (ringOnly) {
      if (lastFrame) applyInput(['clear'],now);
    } else {
      model.skin = skins.get(skin) ?? skins.get('black');
      for (const event of events) applyInput(event,now);
      const dt = lastFrame ? clamp((now-lastFrame)/1000,.001,.05) : .017;
      lastFrame=now;
      const transition = motion && !lifted && view.transition;
      const pose = transition ? handoffPose(view.edge,transition,view.elapsed) : {x:0,y:0,look:0,alpha:1};
      model.lookX = transition ? pose.look : (gaze?.[0] ?? 0);
      model.lookY = transition ? -.10 : (gaze?.[1] ?? 0);
      const blinkTime = model.state.time % 3.4;
      const blink = !motion || blinkTime < 3.15 || blinkTime > 3.33 ? 0 : Math.sin((blinkTime-3.15)/.18*Math.PI);
      renderOfficial(model,{caps:[...held.values()],mouse},dt,now,blink,lifted,view.frown);
      if (!view.mode && transition) {
        surfaceCtx.translate(pose.x,pose.y);
        surfaceCtx.globalAlpha=pose.alpha;
      }
      surfaceCtx.drawImage(actor,0,-7,260,231);
    }
    if (view.mode) {
      surfaceCtx.translate(30,20);
      surfaceCtx.scale(1.11,1.11);
      drawRing(surfaceCtx,view.mode,view.ratio,now,ringOnly);
      if (view.mode === 'saving' && !ringOnly) {
        const pulse = motion ? (Math.sin(now/185)+1)/2 : .5;
        oval(surfaceCtx,90,152,5+pulse*3,5+pulse*3,'#4376ed43');
        oval(surfaceCtx,90,152,3.3,3.3,blue);
      }
    }
    surfaceCtx.restore();
    // A dedicated backing store lets the parent receive ownership without a second copy.
    if (fastPNG) {
      try {
        const png = await encodeFrame();
        parentPort.postMessage({ png }, [png.buffer]);
        return;
      } catch {
        fastPNG = false;
        encoder.destroy();
        chunks.length = 0;
      }
    }
    parentPort.postMessage({ png: surface.toBuffer('image/png') });
  } catch {
    parentPort.postMessage({ error:true });
  }
});
