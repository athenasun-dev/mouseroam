// SPDX-License-Identifier: MPL-2.0
import {translations} from './languages.mjs';

const languages={'zh-Hans':'简体中文','zh-Hant':'繁體中文',en:'English',ja:'日本語',ko:'한국어',
  de:'Deutsch',fr:'Français',es:'Español','pt-BR':'Português (Brasil)'};
export function resolveLanguage(choice,system) {
  if(Object.hasOwn(languages,choice))return choice;
  const tag=String(system).replaceAll('_','-').toLowerCase();
  const base=tag.split('-')[0];
  if(base==='zh')return /^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(tag)?'zh-Hant':'zh-Hans';
  if(base==='pt')return 'pt-BR';
  return Object.hasOwn(languages,base)?base:'en';
}
const browser=typeof document!=='undefined';
const session=globalThis.crossScreenSession;
const headers=session?{'X-CrossScreen-Session':session}:{};
let choice='system';
if(browser){
  try{
    const r=await fetch('/desktop/language',{headers,mode:'same-origin',redirect:'error'});
    if(r.ok)choice=(await r.json()).language;
  }catch{}
}
export const locale=resolveLanguage(choice,browser?navigator.language:'zh-Hans');
export function translate(code,key,...args){
  if(typeof key!=='string')return key;
  const table=translations[code];
  const text=table && Object.hasOwn(table,key)?table[key]:key;
  return args.length?text.replace(/\{(\d+)\}/g,(part,i)=>args[i]??part):text;
}
export function t(key,...args){return translate(locale,key,...args);}

// Run only on static templates before any user text or clipboard content is rendered.
export function localize(root){
  if(locale==='zh-Hans')return;
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  while(walker.nextNode()){
    const node=walker.currentNode;
    const key=node.data.trim();
    if(key && /[一-龥]/.test(key))node.data=node.data.replace(key,()=>t(key));
  }
  for(const element of root.querySelectorAll('[placeholder],[aria-label],[title],[alt]')){
    for(const name of ['aria-label','alt','placeholder','title']){
      const value=element.getAttribute(name);
      if(value)element.setAttribute(name,t(value));
    }
  }
}
if(browser){
  document.documentElement.lang=locale;
  localize(document.body);
  const picker=document.getElementById('language');
  if(picker){
    for(const [code,name] of Object.entries({system:t('跟随系统'),...languages}))picker.add(new Option(name,code));
    picker.value=choice;
    picker.onchange=async()=>{
      picker.disabled=true;
      try{
        const response=await fetch('/desktop/language',{method:'POST',mode:'same-origin',redirect:'error',
          headers:{...headers,'Content-Type':'application/json','X-CrossScreen-Desktop':'1'},
          body:JSON.stringify({language:picker.value})});
        if(!response.ok)throw Error();
        location.reload();
      }catch{
        const note=document.getElementById('language-note');
        note.hidden=false;
        note.textContent=t('无法保存语言设置。');
        picker.value=choice;
        picker.disabled=false;
      }
    };
  }
}
