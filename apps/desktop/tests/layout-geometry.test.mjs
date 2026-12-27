// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { dragOffset, previewScreens, nativeScreenSpans, screenPlacement, screenSeams } from '../ui/layout-geometry.mjs';

test('physical display edges only activate where local and remote screens touch', () => {
  const local = [[0, 0, 1920, 1080], [-1280, -360, 1280, 720]];
  const peer = [[0, 0, 1000, 600], [0, 600, 1000, 400]];
  assert.deepEqual(screenPlacement(local, peer, 'right'), [1920, -140]);
  assert.deepEqual(screenSeams(local, peer, 'right').map(({ start, end }) => [start, end]), [[0, 460], [460, 860]]);
  assert.equal(nativeScreenSpans(local, peer, 'right', 5000), 'layout-spans right 0 0');
  for (const offset of [-1, 0, 1, 173]) {
    const forward = screenPlacement(local, peer, 'right', offset);
    const reverse = screenPlacement(peer, local, 'left', -offset);
    assert.deepEqual(forward.map((coordinate, index) => coordinate + reverse[index]), [0, 0]);
  }
});

test('default layout aligns the contacting monitor when a second Mac screen sits below it', () => {
  const mac = [[0, 0, 2560, 1440], [682, 1440, 1512, 982]];
  const windows = [[0, 0, 3840, 2160]];
  const [forward] = screenSeams(windows, mac, 'left', 0, true);
  assert.deepEqual([forward.start, forward.end], [0, 2160]);
  const [reverse] = screenSeams(mac, windows, 'right', 0, true);
  assert.deepEqual([reverse.start, reverse.end], [0, 1440]);
  assert.equal(reverse.source, mac[0]);
  assert.equal(nativeScreenSpans(windows, mac, 'left', 0, true), 'layout-spans left 0 2160 0 0 3840 2160 0 2160');
  const [a,b] = previewScreens(windows,mac,'left',0,true);
  assert.deepEqual(a,[[0,0,2560,1440]]);
  assert.deepEqual(b,mac);
  assert.deepEqual(screenPlacement(a,b,'left',0,true),[-2560,0]);
  assert.deepEqual(previewScreens(mac,windows,'right',0,true),[b,a]);
  assert.deepEqual(windows,[[0,0,3840,2160]]);
  for (let y=0; y<2160; y++) {
    const fraction = Math.round((y-forward.start)*10000/(forward.end-forward.start));
    const landing = Math.min(reverse.end-1, reverse.start+fraction*(reverse.end-reverse.start)/10000);
    assert.ok(landing>=0 && landing<1440 && Math.abs(landing-y*2/3)<1);
  }
  assert.equal(nativeScreenSpans(mac, windows, 'right', 0, true), 'layout-spans right 0 1440 0 0 2560 1440 0 1440');

  assert.equal(screenSeams(windows, mac, 'left')[0].shift, -131);
  for (const edge of ['left','right']) {
    const opposite = edge === 'left' ? 'right' : 'left';
    assert.equal(dragOffset(edge,opposite,137,480,69,.14),0);
    assert.equal(dragOffset(edge,edge,0,0,28,.14),200);
    assert.equal(dragOffset(edge,edge,200,0,-27,.14),0);
    for (const offset of [-200,0,200]) {
      const [win,book] = previewScreens(windows,mac,edge,offset,true);
      assert.deepEqual([win,book],[a,b]);
      assert.equal(screenPlacement(win,book,edge,offset,true)[1],offset);
      const [out] = screenSeams(windows,mac,edge,offset,true);
      const [back] = screenSeams(mac,windows,opposite,-offset,true);
      assert.equal(out.start,Math.max(0,offset)*1.5);
      assert.equal(out.end,2160+Math.min(0,offset)*1.5);
      assert.equal(out.end-out.start,(back.end-back.start)*1.5);
    }
    assert.equal(screenSeams(windows,mac,edge,1440,true).length,0);
  }
});

test('automatic scaling works vertically and respects manual, legacy and split boundaries', () => {
  const a = [[-3840,-2160,3840,2160]], b = [[0,0,2560,1440]];
  for (const edge of ['up','down']) {
    assert.equal(nativeScreenSpans(a,b,edge,0,true), 'layout-spans '+edge+' -3840 0 -3840 -2160 3840 2160 -3840 0');
  }
  for (const [offset,automatic] of [[100,false],[0,false]]) {
    assert.deepEqual(previewScreens(a,b,'left',offset,automatic),[a,b]);
    const [seam] = screenSeams(a,b,'left',offset,automatic);
    assert.equal(seam.end-seam.start,1440);
  }
  const split = [...b,[0,1440,2560,1440]];
  assert.deepEqual(previewScreens(a,split,'left',0,true),[a,split]);
  assert.deepEqual(screenSeams(a,split,'left',0,true).map(s=>s.end-s.start),[1440,360]);
});

test('only an outer display can anchor automatic alignment', () => {
  const mac = [[0, 0, 1500, 900], [1500, -400, 1300, 1000]];
  const windows = [[0, 0, 1900, 1200]];
  const [seam] = screenSeams(mac, windows, 'right', 0, true);
  assert.deepEqual(seam.source, mac[1]);
  assert.deepEqual([seam.start, seam.end, seam.shift], [-400, 600, -500]);
});

test('layout memory uses trusted identities and actual displays, independent of address and enumeration order', async () => {
  const { layoutProfileId } = await import('../layout.mjs');
  const host = {id:'a',screens:[[0,0,1200,800]]};
  const peer = {id:'b',screens:[[0,0,1024,768]]};
  const key = layoutProfileId([host,peer]);
  assert.equal(key,layoutProfileId([{...peer,address:'192.168.0.2'},host]));
  assert.notEqual(key,layoutProfileId([host,{...peer,id:'c'}]));
  assert.notEqual(key,layoutProfileId([host,{...peer,screens:[...peer.screens,[0,768,1024,768]]}]));
});

test('grid snaps four sides, keeps multi-monitor offsets and rejects collisions', async () => {
  const { snapOrigin }=await import('../ui/layout-geometry.mjs');
  const studio={id:'a',origin:[0,0],screens:[[0,0,1920,1080]]};
  const book={id:'b',origin:[0,-1080],screens:[[0,0,1920,1080]]};
  for(const [x,y] of [[1920,0],[-1920,0],[0,-1080],[0,1080]]) {
    assert.deepEqual(snapOrigin(book,[studio,book],[x+12,y+18],.1),[x,y]);
  }
  assert.equal(snapOrigin(book,[studio,book],[0,0],.1),null);
  const multi={...book,screens:[[0,0,1920,1080],[1920,-200,1280,800]]};
  assert.deepEqual(snapOrigin(multi,[studio,multi],[15,-1100],.1),[0,-1080]);
  assert.equal(snapOrigin(multi,[studio,multi],[-1920,0],.1),null);
  const right={...studio,id:'c',origin:[1920,0]};
  assert.deepEqual(snapOrigin(book,[studio,right,book],[1925,-1090],.1),[1920,-1080]);
});

test('one workstation per computer handles open, closed, mirrored, mixed and legacy reports',async ()=>{
  const {workstation,displayInfo}=await import('../ui/layout-geometry.mjs');
  const {layoutProfileId}=await import('../layout.mjs');
  const external=[[0,0,2560,1440]], dual=[...external,[524,1440,1512,982]];
  const open=workstation(dual,'book',{builtin:1,mirrors:[1,1]});
  assert.deepEqual(open.tiles.map(t=>t.art),['monitor','book']);
  assert.equal(open.mode,'双屏扩展');
  assert.equal(open.tiles[1].y,1440);
  const closed={builtin:-1,mirrors:[1]};
  assert.equal(workstation(external,'book',closed).closed,true);
  const mirrored={builtin:0,mirrors:[2]};
  const mirror=workstation(external,'book',mirrored);
  assert.equal(mirror.mode,'双屏镜像');
  assert.equal(mirror.tiles.length,1);
  assert.ok(mirror.tiles[0].mirror);
  assert.equal(workstation(dual,'tower',{builtin:-1,mirrors:[2,1]}).mode,'双屏混合');
  assert.deepEqual(workstation(dual,'tower').tiles.map(t=>t.art),['tower','monitor']);
  assert.deepEqual(workstation(dual,'laptop',{builtin:1,mirrors:[1,1]}).tiles.map(t=>t.art),['monitor','laptop']);
  const id=info=>layoutProfileId([{id:'one',screens:external,info}]);
  assert.notEqual(id(mirrored),id(closed));
  for(const invalid of [{builtin:3,mirrors:[1]}, {builtin:0,mirrors:[1,1]}, {builtin:0,mirrors:[-1]}, {mirrors:[8]}])
    assert.equal(displayInfo(external,invalid),undefined);
});
