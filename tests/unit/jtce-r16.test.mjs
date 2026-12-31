import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-r16");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc","lib/jtce-vnext/speaker.ts","lib/jtce-vnext/flag.ts","lib/transcript-turns.ts","lib/peer.ts","--outDir",outDir,"--module","commonjs","--target","es2022","--moduleResolution","node","--skipLibCheck","--esModuleInterop"],{cwd:ROOT,stdio:"pipe"});
const S = await import(join(outDir,"jtce-vnext/speaker.js"));
const FLAG = await import(join(outDir,"jtce-vnext/flag.js"));
const TT = await import(join(outDir,"transcript-turns.js"));
const page = readFileSync(join(ROOT,"app/page.tsx"),"utf8");
let n=0; const check=(name,fn)=>{fn();n++;console.log("ok",name)};
const acheck=async(name,fn)=>{await fn();n++;console.log("ok",name)};

check("marker r16",()=>{assert.match(FLAG.JTCE_SPEAKER_MARKER,/20261230-r16/)});
check("ellipsis provisional row renders (was dropped)",()=>{
  const r=TT.applyTranscriptTurnPatch([],"peer1","en",{heard:"…",heardFinal:false,provisional:true,turnId:"u1#0"});
  assert.notEqual(r.dropped,true); assert.equal(r.turns.length,1);
  assert.equal(TT.turnFeedState(r.turns[0]),"translating");
});
check("provisional translation shows, final replaces same id",()=>{
  let r=TT.applyTranscriptTurnPatch([],"peer1","en",{heard:"hello there",heardFinal:false,translated:"నమస్కారం",translatedFinal:false,provisional:true,turnId:"u2#0"});
  assert.equal(r.turns[0].translated,"నమస్కారం");
  r=TT.applyTranscriptTurnPatch(r.turns,"peer1","en",{heard:"hello there friend",heardFinal:true,translated:"నమస్కారం మిత్రమా",translatedFinal:true,turnId:"u2#0"});
  assert.equal(r.turns.length,1); assert.equal(r.turns[0].final,true);
});
await acheck("speculative translate separate budget, interim carries translations",async()=>{
  const sent=[]; let calls=0;
  const cap=new S.SpeakerCapture({generation:"g1",participantId:"me",speakerLang:"en",targetLangs:["te"],
    transport:{broadcast:(e)=>sent.push(e)},
    asr:async()=>({text:"live words here",lang:"en",confidence:.9,servedBy:"x"}),
    translate:async()=>({text:"x"}),
    translateMulti:async({tos})=>{calls++;return{translations:Object.fromEntries(tos.map(t=>[t,"ప్రత్యక్ష పదాలు"])),servedBy:"m"}}});
  const clause={type:"clause",id:"u3",seq:1,clauseSeq:0,clauseStartMs:0,clauseEndMs:1000,audioStartMs:0,onsetMs:0,reason:"speculative",evidence:{voicedMs:1000,meanRms:.01,peakRms:.05}};
  const r=await cap.speculativeFromAudio(new Blob(["x"]),clause);
  assert.equal(r.heard,"live words here"); assert.equal(r.translations.te,"ప్రత్యక్ష పదాలు");
  cap.publishInterim({id:"u3",seq:1,clauseSeq:0,interimSeq:3,heard:r.heard,translations:r.translations});
  assert.equal(sent[0].translations.te,"ప్రత్యక్ష పదాలు");
  for(let i=0;i<10;i++) await cap.speculativeTranslate("more words "+i);
  assert.ok(calls<=9,"speculative capped 8/min + first");
});
check("quota clause-rate",()=>{
  const cap=new S.SpeakerCapture({generation:"g",participantId:"me",speakerLang:"en",targetLangs:["te"],asr:async()=>({text:""}),translate:async()=>({text:""})});
  cap.setParticipants(2); assert.ok(cap.translateCapPerMinute>=12);
});
check("wiring: media interim, onset speculative, receiver provisional",()=>{
  assert.match(page,/kind !== "interim"/);
  assert.match(page,/speculativeFromAudio/);
  assert.match(page,/provisional: true/);
  assert.match(page,/env\.translations\?\.\[myLangRef/);
});
console.log(`r16 ${n} checks passed`);
