// SPDX-License-Identifier: MPL-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {translations} from '../ui/languages.mjs';
import {translate,resolveLanguage} from '../ui/i18n.mjs';

test('automatic locale selection, explicit override and English fallback',()=>{
  for(const [tag,expected] of Object.entries({'zh-TW':'zh-Hant','zh-MO':'zh-Hant','zh_Hant_HK':'zh-Hant','zh-Hans-HK':'zh-Hans',
    'zh-CN':'zh-Hans','pt-PT':'pt-BR','en-GB':'en','fr-CA':'fr','es-MX':'es','ko-KR':'ko','de-CH':'de','ja-JP':'ja','ar':'en'})){
    assert.equal(resolveLanguage('system',tag),expected);
    assert.equal(resolveLanguage('es',tag),'es');
  }
  assert.equal(resolveLanguage('constructor','constructor'),'en');
});

test('pet and plain notices stay distinct and preserve platform shortcuts in all nine languages',()=>{
  const pairs=[
    ['这个窗口把我拦住了。\n按 Alt + Tab 换个窗口试试。','当前窗口限制了切屏\n按 Alt + Tab 换个窗口重试'],
    ['搬好啦，再按 {0}','再按 {0}'],
    ['正在搬运…','正在准备…'],
    ['没搬成功，再复制一次吧。','请重新复制'],
    ['我没能送出操作，再试一次吧。','未能发送键鼠操作，请重试'],
    ['我没能移到位，再试一次吧。','Windows 指针未就位，请重试'],
    ['我先歇会儿。','已暂停共享'],
    ['暂时联系不上另一台电脑了。','设备连接已断开'],
  ];
  for(const code of ['zh-Hans',...Object.keys(translations)]){
    for(const [pet,plain] of pairs){
      assert.notEqual(translate(code,pet),translate(code,plain),code+' '+pet);
      for(const key of [pet,plain]){
        if(code!=='zh-Hans') assert.ok(Object.hasOwn(translations[code],key),code+' '+key);
        const lines=translate(code,key).split('\n');
        assert.equal(lines.length,key.split('\n').length,code+' '+key);
        assert.ok(lines.every(line=>line.trim()));
        if(lines.length===2){
          assert.ok(!lines[0].includes('Alt + Tab'));
          assert.equal(lines[1].split('Alt + Tab').length,2,code+' '+key);
        }
        if(key.includes('{0}')) for(const shortcut of ['⌘V','Ctrl+V']){
          const hint=translate(code,key,shortcut);
          assert.equal(hint.split(shortcut).length,2,code+' '+hint);
          assert.doesNotMatch(hint,/\{\d+\}/);
        }
      }
    }
    const diagnosis=translate(code,'管理员窗口限制输入，请按 Alt + Tab 切换窗口后重试');
    assert.equal(diagnosis.split('Alt + Tab').length,2,code);
  }
});

test('all web templates and delegated native translations have the same nonempty keys and slots',async()=>{
  const rows=Object.keys(translations.en).sort();
  const slots=value=>(value.match(/\{\d+\}/g)??[]).sort();
  assert.deepEqual(Object.keys(translations).sort(),['de','en','es','fr','ja','ko','pt-BR','zh-Hant']);
  for(const [code,table] of Object.entries(translations)){
    assert.deepEqual(Object.keys(table).sort(),rows);
    for(const [key,value] of Object.entries(table)){
      assert.ok(value.trim(),code+' '+key);
      assert.deepEqual(slots(value),slots(key),code+' '+key);
      if(!['zh-Hant','ja'].includes(code))assert.doesNotMatch(value,/[一-龥]/u,code+' '+key);
    }
    const text='X$&{1}设备<>\\';
    assert.ok(translate(code,'移除「{0}」？',text,'trap').includes(text));
  }
  const source=path=>readFile(new URL('../ui/'+path,import.meta.url),'utf8');
  const check=key=>{
    if(/[一-龥]/u.test(key))assert.ok(Object.hasOwn(translations.en,key),'Missing translation '+key);
  };
  for(const file of ['index.html','desktop-setup.html']){
    const html=await source(file);
    for(const m of html.matchAll(/>([^<>]+)<|(?:title|alt|placeholder|aria-label)="([^"]+)"/g))check((m[1]||m[2]||'').trim());
  }
  for(const file of ['first-use.mjs','status.mjs','desktop-setup.mjs','workspaces.mjs','history-shortcut.mjs','layout-geometry.mjs']){
    for(const m of (await source(file)).matchAll(/\bt\((['"])([^'"\n]+)\1/g))check(m[2]);
  }
});
