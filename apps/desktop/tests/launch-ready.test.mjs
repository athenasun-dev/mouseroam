// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {revealContent} from '../ui/launch-ready.mjs';

function mockPage() {
  const frames=[],messages=[],images=[];
  let timeout;
  const page={
    document:{fonts:{ready:Promise.resolve()}},
    chrome:{webview:{postMessage:signal=>messages.push(signal)}},
    requestAnimationFrame:callback=>frames.push(callback),
    setTimeout:callback=>{timeout=callback;return 7;},
    clearTimeout:id=>{assert.equal(id,7);timeout=null;},
    Image:class { decode(){return new Promise(resolve=>images.push({resolve,path:this.src}));} },
  };
  return {page,frames,messages,images,expire:()=>timeout()};
}

test('launch waits for artwork, fonts and the first paint before revealing the page',async()=>{
  const {page,frames,messages,images}=mockPage();
  let fonts;
  page.document.fonts.ready=new Promise(resolve=>{fonts=resolve;});
  const done=revealContent(false,page);
  assert.deepEqual(images.map(i=>i.path),['/dawn.jpg','/mo.png','/hardware.png']);
  for (const image of images) image.resolve();
  await new Promise(setImmediate);
  assert.equal(frames.length,0);
  fonts();
  await new Promise(setImmediate);
  assert.equal(messages.length,0);
  frames.shift()();
  assert.equal(messages.length,0);
  frames.shift()();
  await done;
  assert.deepEqual(messages,['content-ready']);
});

test('paused frames do not trap the native splash or notify twice',async()=>{
  const {page,frames,messages,images,expire}=mockPage();
  page.webkit={messageHandlers:{launch:page.chrome.webview}};
  delete page.chrome;
  const done=revealContent(false,page);
  expire();
  await done;
  for (const image of images) image.resolve();
  await new Promise(setImmediate);
  frames.shift()();
  frames.shift()();
  await new Promise(setImmediate);
  assert.deepEqual(messages,['content-ready']);
});

test('backend errors bypass the paint wait',async()=>{
  const {page,messages,images}=mockPage();
  await revealContent(true,page);
  assert.deepEqual(messages,['launch-error']);
  assert.equal(images.length,0);
});
