/** Dec24: EN rms0.0004 retracted real speech; TE rescue Delayed behind Groq scheduler. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const outDir = join(process.cwd(), ".unit-tmp", "en-te-pickup");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc","lib/stt-capture.ts","--outDir",outDir,"--module","nodenext","--target","es2022","--moduleResolution","nodenext","--skipLibCheck"], {cwd:process.cwd(),stdio:"pipe"});
const S = await import(join(outDir,"stt-capture.js"));
let n=0; const check=(name,fn)=>{fn();n++;console.log(`ok ${n} - ${name}`)};
check("PCM stats: quiet EN speech rms above gate, silence below",()=>{
  const b=new S.TurnPcmBuffer(); const t=Date.now();
  // 1s sine amp 0.01 (rms ~0.007) in 20ms chunks
  for(let c=0;c<50;c++){const p=new Int16Array(320);for(let i=0;i<320;i++)p[i]=Math.round(Math.sin(i/5)*0.01*32767);b.push(p,t+c*20);}
  const st=b.statsFrom(t,0.0012); assert.ok(st.rms>0.0012,st.rms); assert.ok(st.speechMs>=500);
  const b2=new S.TurnPcmBuffer(); b2.push(new Int16Array(16000),t);
  assert.equal(b2.statsFrom(t,0.0012).rms,0);
});
check("call-v4 uses PCM evidence + PCM tick rms",()=>{
  const v4=readFileSync("lib/call-v4.ts","utf8");
  assert.match(v4,/statsFrom\(this\.turnStartedAt/);
  assert.match(v4,/Math\.max\(this\.currentRms\(\), pcmRms\)/);
  assert.match(v4,/alternate-leg retry is a DIFFERENT provider/);
});
check("page rescue alternate-first, no Groq scheduler queue",()=>{
  const page=readFileSync("app/page.tsx","utf8");
  assert.match(page,/rescue goes alternate-leg FIRST/);
  assert.ok(!page.includes('attempts === 1 ? "final" : "retry"'));
});
check("rescue abort armed through body read, 14s",()=>{
  const page=readFileSync("app/page.tsx","utf8");
  assert.match(page,/rescueTimer = setTimeout\(\(\) => rescueCtrl\.abort\(\), 14_000\)/);
  assert.match(page,/clearTimeout\(rescueTimer\);\s+rescueLimiterRef\.current\.release\(\);/);
});
check("Dec26 latency+calm UI",()=>{
  const vt=readFileSync("lib/v4-translate.ts","utf8");
  assert.match(vt,/groqMinuteCoolUntilMs/); assert.match(vt,/c\.score <= 8/);
  const v4=readFileSync("lib/call-v4.ts","utf8");
  assert.match(v4,/attempt === 0 \? 0 : final429DelayMs/);
  assert.match(v4,/lastInterimAt >= 300/);
  const page=readFileSync("app/page.tsx","utf8");
  assert.match(page,/alternateLeg: true,/); assert.ok(!page.includes("spinner-grow"));
  const css=readFileSync("app/globals.css","utf8");
  assert.ok(!css.includes("animation: jt-turn-in")); assert.match(css,/\.ref-bubble-translated \{ min-height/);
});
console.log(`${n} checks pass`);
