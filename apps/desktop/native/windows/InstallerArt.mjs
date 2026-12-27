// SPDX-License-Identifier: MPL-2.0
// MUI expects a bottom-up 24-bit Windows DIB, including the row padding.
import {createCanvas,loadImage} from '@napi-rs/canvas';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const [icon,sky]=await Promise.all([loadImage('target/icon/MouseRoam.iconset/icon_256x256.png'),loadImage('ui/dawn.jpg')]);
function save(name,ctx) {
  const {width:w,height:h}=ctx.canvas, stride=(w*3+3)&~3;
  const bmp=Buffer.alloc(54+stride*h);
  bmp.write('BM');
  for (const [offset,value] of [[2,bmp.length],[10,54],[14,40],[18,w],[22,h],[26,1],[28,24],[34,stride*h]])
    bmp.writeUInt32LE(value,offset);
  const pixels=ctx.getImageData(0,0,w,h).data;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const to=54+(h-1-y)*stride+3*x,from=4*(y*w+x);
    for(let c=0;c<3;c++)bmp[to+c]=pixels[from+2-c];
  }
  return writeFile(join(process.argv[2],name+'.bmp'),bmp,{flag:'wx'});
}
function paw(g,x,y,s,angle,color) {
  g.save();g.translate(x,y);g.rotate(angle);g.scale(s,s);g.fillStyle=color;
  for(const [x,y,r] of [[0,2,3.5],[-4,-1,1.65],[-1.6,-4,1.6],[1.6,-4,1.6],[4,-1,1.65]]){
    g.beginPath();g.ellipse(x,y,r,r*.94,0,0,2*Math.PI);g.fill();
  }
  g.restore();
}
const top=createCanvas(150,57).getContext('2d');
top.fillStyle='#fff';top.fillRect(0,0,150,57);
for(const [i,y] of [34,24,30].entries())paw(top,23+i*25,y,1,1.2,['#e8e9fc','#c5cafb','#8d98fa'][i]);
top.drawImage(icon,91,4,49,49);await save('header',top);
const side=createCanvas(164,314).getContext('2d');
const k=314/sky.height;
side.drawImage(sky,(164-sky.width*k)/2,0,sky.width*k,314);
const tint=side.createLinearGradient(0,0,0,314);
tint.addColorStop(0,'#11194749');tint.addColorStop(.65,'#5452892d');tint.addColorStop(1,'#161930b5');
side.fillStyle=tint;side.fillRect(0,0,164,314);
side.save();side.shadowBlur=16;side.shadowColor='#20193e46';side.shadowOffsetY=5;
side.drawImage(icon,33,64,98,98);side.restore();
side.textAlign='center';side.font='bold 20px Arial';side.fillStyle='#fff';
side.shadowColor='#23234a99';side.shadowBlur=7;side.shadowOffsetY=2;side.fillText('MouseRoam',82,189);
side.shadowBlur=0;side.shadowColor='transparent';
for(const [i,x] of [34,51,75,90].entries())paw(side,x,298-19*i,1.06,.7,['#ffffff42','#ffffff67','#ffffff8a','#ffffffb5'][i]);
await save('side',side);
