// SPDX-License-Identifier: MPL-2.0
import { t } from './i18n.mjs';
// USB HID usages. Bits 0..3 are Ctrl, Shift, Alt/Option and Win/Command.
export const historyKeys = new Map([
  ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890', (name, i) => [4+i, name]),
  ...Array.from({length:12}, (_, i) => [58+i, 'F'+(i+1)]),
]);

export function defaultBinding() {
  return {mask:4, key:25, winV:false};
}

export function bindingError(value) {
  if (!value || Object.keys(value).length !== 3 || !historyKeys.has(value.key)
      || typeof value.winV !== 'boolean') return t('快捷键格式不正确');
  const {mask,key} = value;
  if (!Number.isInteger(mask) || mask < 1 || mask > 15 || mask === 2) return t('请至少按下一个 Shift 以外的修饰键');
  if (mask === 8 && key === 25) return t('请保留系统粘贴键。Windows 可单独开启 Win + V 接管');
  if ((mask === 1 || mask === 8) && [6,25,27].includes(key)) return t('请保留复制、剪切和粘贴快捷键');
  if (mask === 7 && ((key >= 30 && key <= 38) || (key >= 63 && key <= 65))) return t('与设备控制快捷键冲突');
  if ((mask === 4 && key === 61) || (mask === 8 && [15,20].includes(key))) return t('与系统快捷键冲突');
  return '';
}

export function jumpError({mask,key},history,keys) {
  const same=row=>row?.key===key && row.mask===mask;
  if(same(history))return t('与剪贴板历史快捷键冲突');
  if(keys.some(same))return t('与其他设备的快捷键冲突');
  if((mask===8 && [4,7,8,9,11,12,14,16,17,18,19,21,22,23,26,27,29,30,31,32,33,34,35,36,37,38,39].includes(key))
      || (mask===1 && [4,9,17,18,19,22,23,26,28,29].includes(key))
      || (mask===10 && [32,33,34].includes(key)) || (mask===9 && key===20))return t('与系统快捷键冲突');
  return '';
}

export function historyCommand({mask,key,winV}, sourceForm, recording=false) {
  // Win and Command share a HID usage. Unknown/older senders keep Command+V paste.
  const windowsSource = sourceForm === 'tower' || sourceForm === 'laptop';
  return ['history-key',mask,key,Number(winV),Number(recording),Number(windowsSource)].join(' ');
}

// Use physical codes so Option+V remains V even when macOS produces a symbol.
export function recordedBinding(event, winV) {
  const {code} = event;
  if (/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(code)) return null;
  const name = code.replace(/^(Key|Digit)/,'');
  const key = [...historyKeys].find(([,label])=>label===name)?.[0];
  const mask = (event.ctrlKey?1:0)|(event.shiftKey?2:0)|(event.altKey?4:0)|(event.metaKey?8:0);
  return {mask,key,winV};
}

export function bindingLabels({mask,key},platform) {
  const mac=platform==='mac';
  const modifiers=[[1,mac?'Control':'Ctrl'],[4,mac?'Option':'Alt'],[2,'Shift'],[8,mac?'Command':'Win']];
  return [...modifiers.filter(([bit])=>mask&bit).map(([,name])=>name),historyKeys.get(key)];
}
