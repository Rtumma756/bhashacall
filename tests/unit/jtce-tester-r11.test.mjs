// R11 regression guard: Hear button must exist on every screen.
import assert from "node:assert";
import { readFileSync } from "node:fs";
const page = readFileSync(new URL("../../app/page.tsx", import.meta.url), "utf8");
let n=0; const check=(name,fn)=>{fn();n++;console.log("ok",name);};
check("marker r11",()=>assert.match(readFileSync(new URL("../../lib/jtce-vnext/flag.ts",import.meta.url),"utf8"),/20261230-r14/));
for (const where of ["home","joiner","waiting","incall"])
  check(`mode switch on ${where}`,()=>assert.match(page,new RegExp(`renderHearSwitch\\("${where}"`)));
check("shared switch has both buttons",()=>{
  assert.match(page,/data-testid="jtce-hear-translation-btn"/);
  assert.match(page,/data-testid="jtce-original-voice-btn"/);
  assert.match(page,/Hear translation/);
});
check("incall switch sticky (cannot scroll away)",()=>assert.match(page,/position: "sticky"/));
check("speaker default Hear retained",()=>assert.match(page,/resolved\.mode === "speaker"[\s\S]{0,200}"translated"/));
console.log(`jtce-tester-r11: ${n} checks passed`);
