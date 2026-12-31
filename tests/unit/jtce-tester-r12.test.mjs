import assert from "node:assert";
import { readFileSync } from "node:fs";
const page=readFileSync(new URL("../../app/page.tsx",import.meta.url),"utf8");
assert.match(readFileSync(new URL("../../lib/jtce-vnext/flag.ts",import.meta.url),"utf8"),/20261230-r13/);
assert.doesNotMatch(page,/mode-locked-note|locked for this call — end &amp; rejoin to change\.\s*<\/p>/);
assert.match(page,/btn-light/);
console.log("jtce-tester-r12: 3 checks passed");
