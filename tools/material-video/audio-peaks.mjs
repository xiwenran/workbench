import {spawn} from 'node:child_process';import {once} from 'node:events';
export async function audioPeaks(file,{start=0,duration}={}){
 const args=['-v','error',...(start?['-ss',String(start)]:[]),'-i',file,...(duration?['-t',String(duration)]:[]),'-f','f32le','-ac','1','-ar','8000','pipe:1'];
 const p=spawn('ffmpeg',args,{stdio:['ignore','pipe','pipe']});let rest=Buffer.alloc(0),error='',values=[];
 p.stderr.on('data',b=>error+=b);p.stdout.on('data',b=>{const d=Buffer.concat([rest,b]);let i=0;for(;i+640<=d.length;i+=640){let sum=0;for(let j=0;j<160;j++)sum+=d.readFloatLE(i+j*4)**2;values.push(Math.sqrt(sum/160))}rest=Buffer.from(d.subarray(i))});
 const[code]=await once(p,'close');if(code)throw Error('音量分析失败：'+error);const max=values.reduce((a,b)=>Math.max(a,b),.001);return values.map(v=>+(v/max).toFixed(5));
}
