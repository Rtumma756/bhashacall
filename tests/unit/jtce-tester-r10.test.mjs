// R10: Rakesh phone bug — ?jtce=speaker must default Hear
// translation, with in-call Original<->Hear + language switch.
import assert from "node:assert";
import { readFileSync } from "node:fs";
const page = readFileSync(new URL("../../app/page.tsx", import.meta.url), "utf8");
const flag = readFileSync(new URL("../../lib/jtce-vnext/flag.ts", import.meta.url), "utf8");
let n = 0; const check = (name, fn) => { fn(); n++; console.log("ok", name); };
check("marker r10", () => assert.match(flag, /20261230-r10/));
check("speaker defaults Hear", () => assert.match(page,
  /resolved\.mode === "speaker" && voiceModeRef\.current === "call"[\s\S]{0,200}voiceModeRef\.current = "translated"/));
check("restore does not re-lock Original", () => assert.match(page,
  /jtceModeRef\.current === "speaker" && \(!saved\.mode \|\| saved\.mode === "call"\)/));
check("prominent switch row", () => {
  assert.match(page, /data-testid="jtce-hear-translation-btn"/);
  assert.match(page, /data-testid="jtce-original-voice-btn"/);
  assert.match(page, /data-testid="jtce-my-lang-select"/);
  assert.match(page, /onChange=\{\(e\) => changeMyLang\(e\.target\.value as Lang\)\}/);
});
check("Hear pill not buried in Settings", () =>
  assert.match(page, /data-testid="voice-mode-translated-pill"/));
check("no speaker lock on pills/lang/settings", () => {
  assert.doesNotMatch(page, /disabled=\{callState === "connected"\}/);
  assert.match(page, /mode-switch-note/);
  assert.match(page, /no rejoin needed/);
});
check("legacy lock preserved off-speaker", () =>
  assert.match(page, /callState === "connected" && jtceMode !== "speaker"/));
console.log(`jtce-tester-r10: ${n} checks passed`);
