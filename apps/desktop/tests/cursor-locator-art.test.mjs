// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { motionAt, renderLocator } from '../native/cursor-locator.mjs';

const styles = ['black','orangeWhite','shorthair','siamese','oddWhite','tuxedo','ragdoll','bengal','lihua','ring'];
const file = style => style === 'black' ? 'CursorLocator.png' : 'CursorLocator-' + style + '.png';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const available = existsSync(new URL('../../../brand/mouseroam-on-duty-v1.png', import.meta.url));
const tool = fileURLToPath(new URL('../native/cursor-locator.mjs', import.meta.url));
const run = (arg,env = process.env) => execFileSync(process.execPath,[tool,arg],{ env, encoding:'utf8' }).trim();

test('locator motion follows the 200 / 800 / 1200 ms landmarks with a still frame for reduced motion', () => {
  assert.equal(motionAt(0).opacity, 0);
  assert.ok(motionAt(100).scale > 1);
  for (const t of [200, 300, 400, 600, 800]) {
    const s = motionAt(t);
    assert.equal(s.opacity, 1);
    assert.equal(s.scale, 1);
    assert.equal(s.blink, 0);
  }
  assert.equal(motionAt(300).ring, 0);
  assert.equal(motionAt(500).blink, 1);
  assert.equal(motionAt(1000).opacity, .5);
  assert.equal(motionAt(1200).opacity, 0);
});

test('locator atlases have transparent gutters, distinct opening tiles and a shared cool-white rim', async () => {
  const hashes = {};
  for (const style of available ? styles : ['ring']) {
    const atlas = await renderLocator(available,style);
    hashes[file(style)] = digest(atlas.toBuffer('image/png'));
    assert.deepEqual([atlas.width, atlas.height], [1536, 1728]);
    const ctx = atlas.getContext('2d');
    const totals = [], eyes = [], frames = [];
    for (let n = 0; n < 72; n++) {
      const { data } = ctx.getImageData((n % 8) * 192, Math.floor(n / 8) * 192, 192, 192);
      let coverage = 0, yellow = 0, peak = 0, left = 192;
      const ripple = style === 'ring';
      const radius = ripple ? 11 + 20 * (1 - (1 - n / 72) ** 3) : 32 * motionAt(n * 1000 / 60).radius;
      let highlights = 0, distanceSum = 0, redSum = 0, shadow = 0;
      for (let y = 0; y < 192; y++) for (let x = 0; x < 192; x++) {
        const i = (y * 192 + x) * 4;
        if (!data[i + 3]) continue;
        assert.ok(x > 0 && x < 191 && y > 0 && y < 191, 'no paint on tile boundary');
        // The left arc is always clear of the cat and arrow.
        if (ripple || (x < 64 && n === 4)) {
          const distance = Math.hypot(x+.5-72, y+.5-80) / 2;
          assert.ok(distance > radius * .6 && distance < radius + 5, 'clear center and soft outer edge');
          if (data[i+3] > 96) {
            assert.ok(data[i+2] >= data[i] - 3 && data[i+2] - data[i] < 32,
              'thin cool-white highlight, no saturated violet stroke');
            highlights++;
            redSum += data[i];
            distanceSum += distance;
          }
          if (data[i+3] >= 20 && data[i] < 80 && data[i+2] < 110) shadow++;
        }
        coverage += data[i + 3];
        peak = Math.max(peak,data[i + 3]);
        left = Math.min(left,x);
        if (data[i] > 198 && data[i + 1] > 198 && data[i + 2] < 140 && data[i + 3] > 180) yellow++;
      }
      if (ripple || n === 4) {
        assert.ok(highlights > 100 && shadow > 20, style + ' missing highlight or shadow ' + n);
        assert.ok(redSum / highlights > 200, style + ' dim highlight ' + n);
        assert.ok(Math.abs(distanceSum / highlights - radius) < .2, style + ' wrong ripple radius ' + n);
      }
      if (ripple) {
        // Native playback reads tile 0 to detect a brand-free build. It
        // applies the 720 ms fade after drawing, including in reduced motion.
        assert.ok(peak >= 215, 'all pure ripple tiles must be visible before the native fade');
        continue;
      }
      if (n === 4) assert.ok(left < 40, style + ' missing opening pulse');
      if (n === 18) assert.equal(peak,255,style + ' reduced motion');
      if (n >= 4 && n <= 60) assert.ok(peak >= 96, style + ' Windows visible frame ' + n);
      if (n === 18 || n === 30 || n === 40) frames.push(digest(data));
      totals.push(coverage);
      eyes.push(yellow);
    }
    if (style === 'ring') continue;
    assert.equal(totals[0], 0, 'tile 0 of a pet atlas must be transparent for native clock selection');
    // Both native renderers start the pet at index 4. A merely nonempty tile may
    // still be nearly transparent, especially with a very short crossing.
    assert.equal(motionAt(4 * 1000 / 60).opacity, 1);
    assert.ok(totals[4] >= .8 * totals[18], 'first displayed frame must have substantial coverage');
    assert.ok(totals.slice(1).every(v => v > 0), style + ' must not report a blank frame');
    assert.ok(totals[60] < totals[48] && totals[71] < totals[60] / 50);
    assert.notEqual(frames[0],frames[1],style + ' blinks');
    assert.equal(frames[0],frames[2],style + ' opens eyes again');
    if (style === 'black') {
      assert.ok(eyes[4] > 100, 'the eyes must already be visible on the first displayed frame');
      assert.ok(eyes[18] > 100 && eyes[30] < eyes[18] / 2 && eyes[40] === eyes[18]);
    }
  }
  if (available) {
    assert.equal(new Set(Object.values(hashes)).size, styles.length, 'each coat and ring needs its own artwork');
    if (process.env.MOUSEROAM_ICON !== 'fallback') {
      assert.deepEqual(JSON.parse(run('--hashes')),hashes);
      assert.equal(run('--hash'),hashes['CursorLocator.png']);
    }
  }
});

test('brand-free builds and explicit fallback use only the tracking ring and preserve --hash', async () => {
  const env = { ...process.env, MOUSEROAM_ICON:'fallback' };
  const ring = digest((await renderLocator(false)).toBuffer('image/png'));
  assert.equal(ring, digest((await renderLocator(true,'ring')).toBuffer('image/png')));
  const hashes = Object.fromEntries(styles.map(style => [file(style),ring]));
  assert.deepEqual(JSON.parse(run('--hashes',env)),hashes);
  assert.equal(run('--hash',env),ring);
  if (!available) assert.deepEqual(JSON.parse(run('--hashes')),hashes);
});
