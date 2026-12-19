/** JTCE-R3 semantic turn/revision linking.
 * Synthetic fixtures only — no live claim, no audio/text retained.
 * Association evidence is NOT semantic ground truth: no
 * translation-correctness or hallucination-detection claim.
 * Expected graphs below are written in the fixture data
 * (independent oracle), never computed by the code under test. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-turn-graph");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc", "lib/jtce/index.ts", "--outDir", outDir,
  "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node10", "--skipLibCheck"],
  { cwd: ROOT, stdio: "pipe" });
const J = createRequire(import.meta.url)(join(outDir, "index.js"));
const page = readFileSync(join(ROOT, "app/page.tsx"), "utf8");
const facade = readFileSync(join(ROOT, "lib/jtce/index.ts"), "utf8");
const graphSrc = readFileSync(join(ROOT, "lib/jtce/turn-graph.ts"), "utf8");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok: ${name}`); };

/* ---- fixture DSL interpreter (test harness only) ---- */
function runOps(g, ops) {
  const returns = [];
  for (const op of ops) {
    const [name, ...a] = op;
    let r = null;
    if (name === "span") r = g.declareSpan({ spanId: a[0], participantId: a[1] ?? "other", generation: a[2] ?? 1, provider: a[3] ?? "live" });
    else if (name === "utt") r = g.declareUtterance({ utteranceId: a[0], participantId: a[1] ?? "other", generation: a[2] ?? 1, provider: a[3] ?? "live", spanIds: a[4] ?? [], evidenceClass: a[5] ?? "derived", basis: a[6] ?? "code-turn-window" });
    else if (name === "turn") r = g.declareTurn({ turnId: a[0], nativeTurnId: a[1] ?? null, participantId: a[2] ?? "other", generation: a[3] ?? 1, provider: a[4] ?? "live", utteranceIds: a[5] ?? [], evidenceClass: a[6] ?? "unknown", basis: a[7] ?? "unspecified" });
    else if (name === "event") r = g.noteProviderEvent(J.normalizeProviderEvent({ generation: 1, participantId: "other", provider: "live", ...a[0] }));
    else if (name === "assoc") r = g.associate({ kind: a[0], fromId: a[1], toId: a[2], evidenceClass: a[3], basis: a[4], confidence: a[5] });
    else if (name === "ambig") r = g.declareAmbiguous({ kind: a[0], fromId: a[1], candidateToIds: a[2], basis: a[3] ?? "ambiguous-window" });
    else if (name === "output") r = g.declareOutput({ outputId: a[0], participantId: a[1] ?? "other", generation: a[2] ?? 1, provider: a[3] ?? "live", revisionIds: (a[4] ?? []).map((x) => subst(x, returns)), turnIds: (a[5] ?? []).map((x) => subst(x, returns)), utteranceIds: (a[6] ?? []).map((x) => subst(x, returns)), listenerIds: a[7] ?? [], evidenceClass: a[8] ?? "derived", basis: a[9] ?? "code-turn-id" });
    else if (name === "render") r = g.noteRender({ outputId: subst(a[0], returns), revisionId: a[1] ? subst(a[1], returns) : a[1], listenerId: a[2] ?? "me", state: a[3] });
    else if (name === "supersede") r = g.supersede({ newRevisionId: subst(a[0], returns), oldRevisionId: subst(a[1], returns), correctionKind: a[2], evidenceClass: a[3], basis: a[4], deterministic: a[5] });
    else if (name === "lifecycle") r = g.noteLifecycle({ kind: a[0], participantId: a[1] ?? "other", generation: a[2] ?? 1, provider: a[3] ?? "live" });
    else if (name === "commit") r = g.commitRevision(subst(a[0], returns));
    else throw new Error(`unknown op ${name}`);
    returns.push(r);
  }
  return returns;
}
function subst(v, returns) {
  if (typeof v !== "string" || !v.startsWith("$")) return v;
  const r = returns[Number(v.slice(1))];
  return typeof r === "object" && r !== null ? (r.revisionId ?? r.turnId) : r;
}
function verifyFixture(fx) {
  const g = new J.TurnGraph(fx.opts);
  const returns = runOps(g, fx.ops);
  const exp = fx.expect ?? {};
  for (const [kind, from, to, cls, committed] of exp.edges ?? []) {
    const e = g.edge(kind, subst(from, returns), subst(to, returns));
    assert.ok(e, `${fx.name}: missing edge ${kind} ${from}->${to}`);
    assert.equal(e.evidenceClass, cls, `${fx.name}: ${kind} class`);
    if (committed !== undefined) assert.equal(e.committed, committed, `${fx.name}: ${kind} committed`);
    assert.equal(e.verified, cls === "explicit", `${fx.name}: verified iff explicit`);
  }
  for (const [kind, from, to] of exp.absentEdges ?? [])
    assert.equal(g.edge(kind, subst(from, returns), subst(to, returns)), null,
      `${fx.name}: edge must be absent ${kind} ${from}->${to}`);
  if (exp.unlinkedTurns !== undefined)
    assert.equal(g.gaps().unlinkedTurns.length, exp.unlinkedTurns, `${fx.name}: unlinkedTurns`);
  if (exp.unlinkedUtterances !== undefined)
    assert.equal(g.gaps().unlinkedUtterances.length, exp.unlinkedUtterances, `${fx.name}: unlinkedUtterances`);
  for (const [rev, state] of Object.entries(exp.revisionStates ?? {}))
    assert.equal(g.revision(subst(rev, returns))?.state, state, `${fx.name}: revision ${rev} state`);
  for (const [key, state] of Object.entries(exp.listenerStates ?? {})) {
    const [rev, listener] = key.split("@");
    assert.equal(g.listenerState(subst(rev, returns), listener), state,
      `${fx.name}: listenerState ${key}`);
  }
  for (const [counter, value] of Object.entries(exp.counters ?? {}))
    assert.equal(g[counter], value, `${fx.name}: counter ${counter}`);
  if (exp.coverage) {
    const cov = g.coverageByPath();
    for (const [path, classes] of Object.entries(exp.coverage))
      for (const [cls, n] of Object.entries(classes))
        assert.equal(cov[path]?.edgesByClass[cls] ?? 0, n,
          `${fx.name}: coverage ${path}.${cls}`);
  }
  return g;
}

/* ---- 120 fixtures, expected graph written in fixture data ---- */
const FIXTURES = [];
const add = (family, name, ops, expect, opts) =>
  FIXTURES.push({ family, name, ops, expect, opts });

// explicit (12): provider-native / code-turn / annotation bases verify;
// non-identity bases never do.
for (let i = 0; i < 12; i++) {
  const provider = ["live", "groq", "groq-transcribe"][i % 3];
  if (i < 6) add("explicit", `explicit-native-${i}`,
    [["utt", "u1", "other", 1, provider],
     ["turn", "t1", `nat-${i}`, "other", 1, provider, ["u1"], "explicit", "provider-native-id"]],
    { edges: [["utterance-in-turn", "u1", "t1", "explicit", true]], unlinkedTurns: 0,
      coverage: { [provider === "groq-transcribe" ? "groq" : provider]:
        { explicit: 1, unknown: 0 } } });
  else if (i < 9) add("explicit", `explicit-annotation-${i}`,
    [["span", "s1"], ["utt", "u1", "other", 1, provider, ["s1"], "explicit", "explicit-annotation"]],
    { edges: [["span-in-utterance", "s1", "u1", "explicit", true]] });
  else add("explicit", `explicit-claim-on-nonidentity-basis-downgraded-${i}`,
    [["utt", "u1"], ["turn", "t1", null, "other", 1, provider],
     ["assoc", "utterance-in-turn", "u1", "t1", "explicit",
      ["timestamp-proximity", "transcript-similarity", "arrival-order"][i - 9]]],
    { edges: [["utterance-in-turn", "u1", "t1", "ambiguous", false]],
      unlinkedTurns: 1, counters: { falseVerifiedBlocked: 1 } });
}

// split/merge (12): many spans->one utt, one utt->many turns,
// many utts->one output, one turn->many outputs, one output->many listeners.
for (let i = 0; i < 12; i++) {
  if (i < 3) { const n = 2 + i;
    add("split-merge", `many-spans-one-utterance-${n}`,
      [...Array.from({ length: n }, (_, k) => ["span", `s${k}`]),
       ["utt", "u1", "other", 1, "groq", Array.from({ length: n }, (_, k) => `s${k}`), "derived", "code-turn-window"]],
      { edges: Array.from({ length: n }, (_, k) =>
          ["span-in-utterance", `s${k}`, "u1", "derived", true]) });
  } else if (i < 6) { const n = i - 1;
    add("split-merge", `one-utterance-many-turns-${n}`,
      [["utt", "u1"],
       ...Array.from({ length: n }, (_, k) =>
         ["turn", `t${k}`, `nat${k}`, "other", 1, "live", ["u1"], "derived", "code-turn-window"])],
      { edges: Array.from({ length: n }, (_, k) =>
          ["utterance-in-turn", "u1", `t${k}`, "derived", true]), unlinkedTurns: 0 });
  } else if (i < 9) { const n = i - 4;
    add("split-merge", `many-utterances-one-combined-output-${n}`,
      [...Array.from({ length: n }, (_, k) => ["utt", `u${k}`]),
       ["output", "o1", "other", 1, "live", [], [], Array.from({ length: n }, (_, k) => `u${k}`), ["me"], "derived", "code-turn-id"]],
      { edges: [...Array.from({ length: n }, (_, k) =>
          ["utterance-in-output", `u${k}`, "o1", "derived", true]),
        ["output-to-listener", "o1", "listener:g1:me", "derived", true]] });
  } else if (i < 11) {
    add("split-merge", `one-turn-many-outputs-${i}`,
      [["turn", "t1", "nat1"],
       ["output", "o1", "other", 1, "live", [], ["t1"], [], ["me"]],
       ["output", "o2", "other", 1, "live", [], ["t1"], [], ["me", "peer2"]]],
      { edges: [["turn-in-output", "t1", "o1", "derived", true],
        ["turn-in-output", "t1", "o2", "derived", true],
        ["output-to-listener", "o2", "listener:g1:peer2", "derived", true]] });
  } else add("split-merge", "one-output-many-listeners",
    [["output", "o1", "other", 1, "live", [], [], [], ["me", "peer2", "peer3"]]],
    { edges: [["output-to-listener", "o1", "listener:g1:me", "derived", true],
      ["output-to-listener", "o1", "listener:g1:peer2", "derived", true],
      ["output-to-listener", "o1", "listener:g1:peer3", "derived", true]] });
}

// partial/final revisions (12)
for (let i = 0; i < 12; i++) {
  if (i < 4) add("partial-final", `partial-provisional-then-final-committed-${i}`,
    [["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e1", textLength: 3 + i }],
     ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2", textLength: 9 + i }]],
    { revisionStates: { $0: "provisional", $1: "committed" },
      edges: [["turn-has-revision", "turn-g1-other-1", "$0", "explicit", true],
        ["turn-has-revision", "turn-g1-other-1", "$1", "explicit", true]],
      unlinkedTurns: 1 }); // no utterance evidence: stays unlinked
  else if (i < 7) add("partial-final", `heard-and-translated-channels-${i}`,
    [["event", { kind: "final", channel: "heard", nativeTurnId: "n1", nativeEventId: "h1", textLength: 5 }],
     ["event", { kind: "final", channel: "translated", nativeTurnId: "n1", nativeEventId: "t1", textLength: 6 }]],
    { revisionStates: { $0: "committed", $1: "committed" }, unlinkedTurns: 1 });
  else if (i < 10) add("partial-final", `commit-provisional-explicitly-${i}`,
    [["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["commit", "$0"]],
    { revisionStates: { $0: "committed" } });
  else add("partial-final", `final-without-partial-${i}`,
    [["event", { kind: "final", nativeTurnId: `n${i}`, nativeEventId: `e${i}`, providerMonoMs: 100 * i }]],
    { revisionStates: { $0: "committed" },
      edges: [["turn-has-revision", "turn-g1-other-1", "$0", "explicit", true]] });
}

// corrections/supersession (14)
const CORRECTION_KINDS = ["recognition-revision", "speaker-self-correction", "translation-regeneration"];
for (let i = 0; i < 14; i++) {
  const kind = CORRECTION_KINDS[i % 3];
  const base = [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
    ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2" }]];
  if (i < 6) add("corrections", `explicit-${kind}-${i}`,
    [...base, ["supersede", "$1", "$0", kind, "explicit", "provider-supersedes-id"]],
    { revisionStates: { $0: "superseded", $1: "committed" },
      edges: [["revision-supersedes", "$1", "$0", "explicit", true]],
      counters: { unsupportedCorrectionsCommitted: 0 } });
  else if (i < 9) add("corrections", `deterministic-derived-${kind}-${i}`,
    [...base, ["supersede", "$1", "$0", kind, "derived", "code-turn-id", true]],
    { revisionStates: { $0: "superseded" },
      edges: [["revision-supersedes", "$1", "$0", "derived", true]] });
  else if (i < 12) add("corrections", `ambiguous-${kind}-uncommitted-${i}`,
    [...base, ["supersede", "$1", "$0", kind, "ambiguous", "ambiguous-window"]],
    { revisionStates: { $0: "committed", $1: "committed" },
      edges: [["revision-supersedes", "$1", "$0", "ambiguous", false]],
      counters: { unsupportedCorrectionsUncommitted: 1,
        unsupportedCorrectionsCommitted: 0 } });
  else add("corrections", `estimated-${kind}-uncommitted-${i}`,
    [...base, ["supersede", "$1", "$0", kind, "estimated", "code-turn-window"]],
    { revisionStates: { $0: "committed" },
      edges: [["revision-supersedes", "$1", "$0", "estimated", true]],
      counters: { unsupportedCorrectionsUncommitted: 1 } });
}

// simultaneous speakers (12): never cross participant
for (let i = 0; i < 12; i++) {
  if (i < 6) add("simultaneous", `two-speakers-independent-${i}`,
    [["utt", "ua", "alice", 1, "live"], ["utt", "ub", "bob", 1, "live"],
     ["turn", "ta", "na", "alice", 1, "live", ["ua"], "explicit", "provider-native-id"],
     ["turn", "tb", "nb", "bob", 1, "live", ["ub"], "explicit", "provider-native-id"]],
    { edges: [["utterance-in-turn", "ua", "ta", "explicit", true],
        ["utterance-in-turn", "ub", "tb", "explicit", true]],
      absentEdges: [["utterance-in-turn", "ua", "tb"],
        ["utterance-in-turn", "ub", "ta"]], unlinkedTurns: 0 });
  else add("simultaneous", `cross-speaker-link-rejected-${i}`,
    [["utt", "ua", "alice", 1, "live"],
     ["turn", "tb", "nb", "bob", 1, "live"],
     ["assoc", "utterance-in-turn", "ua", "tb", "explicit", "provider-native-id"]],
    { absentEdges: [["utterance-in-turn", "ua", "tb"]],
      unlinkedTurns: 1, counters: { crossParticipantRejected: 1 } });
}

// out-of-order / duplicate (10)
for (let i = 0; i < 10; i++) {
  if (i < 4) add("out-of-order-duplicate", `duplicate-native-event-deduped-${i}`,
    [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }]],
    { revisionStates: { $0: "committed" },
      counters: { duplicateEventsBlocked: 1 } });
  else if (i < 7) add("out-of-order-duplicate", `duplicate-association-no-promotion-${i}`,
    [["utt", "u1"], ["turn", "t1"],
     ["assoc", "utterance-in-turn", "u1", "t1", "estimated", "code-turn-window", 0.5],
     ["assoc", "utterance-in-turn", "u1", "t1", "estimated", "code-turn-window", 0.6],
     ["assoc", "utterance-in-turn", "u1", "t1", "estimated", "code-turn-window", 0.6]],
    { edges: [["utterance-in-turn", "u1", "t1", "estimated", true]],
      counters: { duplicateAssociationsBlocked: 2,
        estimatedPromotionsBlocked: 2 } });
  else add("out-of-order-duplicate", `out-of-order-provider-timestamps-preserved-${i}`,
    [["event", { kind: "final", nativeTurnId: "n2", nativeEventId: "e2", providerMonoMs: 2000 }],
     ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1", providerMonoMs: 1000 }]],
    { revisionStates: { $0: "committed", $1: "committed" }, unlinkedTurns: 2,
      absentEdges: [["utterance-in-turn", "u1", "turn-g1-other-1"]] });
}

// missing provider IDs (12): unlinked preserved, link-nothing adversarial
for (let i = 0; i < 12; i++) {
  if (i < 5) add("missing-ids", `live-no-native-id-unlinked-${i}`,
    [["span", "s1"], ["utt", "u1", "other", 1, "live", ["s1"]],
     ["event", { kind: "final", textLength: 10 + i, providerMonoMs: 500 }]],
    { unlinkedTurns: 1, unlinkedUtterances: 1,
      coverage: { live: { unknown: 0, explicit: 0 } } });
  else if (i < 8) add("missing-ids", `partials-without-id-do-not-group-${i}`,
    [["event", { kind: "partial", textLength: 2 }],
     ["event", { kind: "partial", textLength: 4 }],
     ["event", { kind: "final", textLength: 6 }]],
    { unlinkedTurns: 3,
      revisionStates: { $0: "provisional", $1: "provisional", $2: "committed" } });
  else if (i < 10) add("missing-ids", `adversarial-link-nothing-nearest-span-${i}`,
    // Span ends 1ms before the final: nearest-timestamp linking
    // would link; correct behaviour links nothing.
    [["span", "s1"], ["utt", "u1", "other", 1, "live", ["s1"]],
     ["event", { kind: "final", providerMonoMs: 1001, textLength: 8 }]],
    { unlinkedTurns: 1,
      absentEdges: [["utterance-in-turn", "u1", "turn-g1-other-1"]] });
  else add("missing-ids", `leave-unlinked-would-be-wrong-but-honest-${i}`,
    // Ground truth (fixture author) knows u1 produced this final,
    // but no explicit evidence exists: honest unknown beats a
    // guessed link. Later explicit resolution retains history.
    [["utt", "u1"],
     ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["assoc", "utterance-in-turn", "u1", "turn-g1-other-1", "ambiguous", "ambiguous-window"],
     ["assoc", "utterance-in-turn", "u1", "turn-g1-other-1", "explicit", "explicit-annotation"]],
    { edges: [["utterance-in-turn", "u1", "turn-g1-other-1", "explicit", true]],
      unlinkedTurns: 0 });
}

// ambiguous windows (12)
for (let i = 0; i < 12; i++) {
  const n = 2 + (i % 3);
  if (i < 8) add("ambiguous", `ambiguous-window-${n}-candidates-${i}`,
    [["utt", "u1"],
     ...Array.from({ length: n }, (_, k) => ["turn", `t${k}`, `nat${k}`]),
     ["ambig", "utterance-in-turn", "u1",
       Array.from({ length: n }, (_, k) => `t${k}`), "ambiguous-window"]],
    { edges: Array.from({ length: n }, (_, k) =>
        ["utterance-in-turn", "u1", `t${k}`, "ambiguous", false]),
      unlinkedTurns: n });
  else add("ambiguous", `ambiguous-then-explicit-resolution-history-${i}`,
    [["utt", "u1"], ["turn", "t1", "nat1"], ["turn", "t2", "nat2"],
     ["ambig", "utterance-in-turn", "u1", ["t1", "t2"], "ambiguous-window"],
     ["assoc", "utterance-in-turn", "u1", "t2", "explicit", "explicit-annotation"]],
    { edges: [["utterance-in-turn", "u1", "t1", "ambiguous", false],
        ["utterance-in-turn", "u1", "t2", "explicit", true]],
      unlinkedTurns: 1 });
}

// partial rendering / listener divergence (10)
for (let i = 0; i < 10; i++) {
  const base = [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
    ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2" }]];
  if (i < 3) add("listener-divergence", `superseded-before-render-${i}`,
    [...base, ["output", "o1", "other", 1, "live", ["$0"], [], [], ["me"]],
     ["supersede", "$1", "$0", "recognition-revision", "explicit", "provider-supersedes-id"]],
    { listenerStates: { "$0@me": "superseded-before-render" } });
  else if (i < 5) add("listener-divergence", `superseded-after-partial-${i}`,
    [...base, ["output", "o1", "other", 1, "live", ["$0"], [], [], ["me"]],
     ["render", "o1", null, "me", "partial"],
     ["supersede", "$1", "$0", "recognition-revision", "explicit", "provider-supersedes-id"]],
    { listenerStates: { "$0@me": "superseded-after-partial" } });
  else if (i < 7) add("listener-divergence", `correction-required-after-full-render-${i}`,
    [...base, ["output", "o1", "other", 1, "live", ["$0"], [], [], ["me"]],
     ["render", "o1", null, "me", "graph-rendered"],
     ["supersede", "$1", "$0", "speaker-self-correction", "explicit", "explicit-annotation"]],
    { listenerStates: { "$0@me": "correction-required" },
      edges: [["output-to-listener", "o1", "listener:g1:me", "explicit", true]] });
  else if (i < 9) add("listener-divergence", `listeners-diverge-${i}`,
    [...base, ["output", "o1", "other", 1, "live", ["$0"], [], [], ["me", "peer2"]],
     ["render", "o1", null, "me", "graph-rendered"],
     ["supersede", "$1", "$0", "translation-regeneration", "explicit", "provider-supersedes-id"]],
    { listenerStates: { "$0@me": "correction-required",
        "$0@peer2": "superseded-before-render" } });
  else add("listener-divergence", "pending-vs-unresolved-vs-rendered",
    [...base, ["output", "o1", "other", 1, "live", ["$0"], [], [], ["me"]]],
    { listenerStates: { "$0@me": "pending", "$1@me": "unresolved" } });
}

// reconnect / cancel / End (8)
for (let i = 0; i < 8; i++) {
  if (i < 3) add("reconnect-cancel-end", `provider-cancel-cancels-provisional-${i}`,
    [["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["event", { kind: "cancelled", nativeTurnId: "n1", nativeEventId: "e2" }]],
    { revisionStates: { $0: "cancelled", $1: "cancelled" } });
  else if (i < 5) add("reconnect-cancel-end", `after-end-inflight-final-also-rejected-${i}`,
    // D2 explicit decision: finished scope is immutable; an
    // in-flight final after End is rejected + counted too.
    [["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["lifecycle", "end", "other", 1, "live"],
     ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2" }],
     ["event", { kind: "final", nativeTurnId: "n9", nativeEventId: "e9" }]],
    { revisionStates: { $0: "provisional" },
      counters: { rejectedAfterEnd: 2 }, unlinkedTurns: 1 });
  else if (i < 7) add("reconnect-cancel-end", `reconnect-new-generation-no-cross-link-${i}`,
    [["utt", "u1", "other", 1, "live"],
     ["lifecycle", "reconnect", "other", 1, "live"],
     ["turn", "t2", "nat2", "other", 2, "live"],
     ["assoc", "utterance-in-turn", "u1", "t2", "explicit", "provider-native-id"]],
    { absentEdges: [["utterance-in-turn", "u1", "t2"]],
      counters: { crossGenerationRejected: 1 }, unlinkedTurns: 1 });
  else add("reconnect-cancel-end", "cancel-after-commit-keeps-committed",
    [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["event", { kind: "cancelled", nativeTurnId: "n1", nativeEventId: "e2" }]],
    { revisionStates: { $0: "committed", $1: "cancelled" } });
}

// contradictory / telemetry-loss (6)
for (let i = 0; i < 6; i++) {
  if (i < 2) add("contradictory", `render-verified-never-upgrades-source-edge-${i}`,
    [["utt", "u1"], ["turn", "t1", "nat1", "other", 1, "live", ["u1"], "estimated", "code-turn-window"],
     ["output", "o1", "other", 1, "live", [], ["t1"], [], ["me"]],
     ["render", "o1", null, "me", "graph-rendered"]],
    { edges: [["utterance-in-turn", "u1", "t1", "estimated", true],
        ["output-to-listener", "o1", "listener:g1:me", "explicit", true]] });
  else if (i < 4) add("contradictory", `telemetry-gap-recorded-links-unchanged-${i}`,
    [["utt", "u1"], ["turn", "t1", "nat1", "other", 1, "live", ["u1"], "derived", "code-turn-window"],
     ["lifecycle", "telemetry-gap", "other", 1, "live"]],
    { edges: [["utterance-in-turn", "u1", "t1", "derived", true]],
      counters: { telemetryGaps: 1 } });
  else add("contradictory", `contradictory-weaker-claim-does-not-demote-${i}`,
    [["utt", "u1"], ["turn", "t1", "nat1"],
     ["assoc", "utterance-in-turn", "u1", "t1", "explicit", "provider-native-id"],
     ["assoc", "utterance-in-turn", "u1", "t1", "ambiguous", "ambiguous-window"]],
    { edges: [["utterance-in-turn", "u1", "t1", "explicit", true]],
      counters: { duplicateAssociationsBlocked: 1 } });
}


/* ---- QA fix round fixtures (independent QA NO SHIP, D1-D8) ---- */
// D1: explicit claim on weak basis -> ambiguous/unknown UNCOMMITTED.
for (const [basis, cls] of [["ambiguous-window", "ambiguous"],
    ["unspecified", "unknown"], ["code-turn-window", "ambiguous"],
    ["invented-basis", "unknown"], ["", "unknown"]])
  add("qa-fix", `d1-explicit-on-weak-basis-${basis || "empty"}`,
    [["utt", "u1"], ["turn", "t1"],
     ["assoc", "utterance-in-turn", "u1", "t1", "explicit", basis]],
    { edges: [["utterance-in-turn", "u1", "t1", cls, false]],
      unlinkedTurns: 1, counters: { falseVerifiedBlocked: 1 } });
// D1: derived/estimated on weak basis also never committed.
for (const [claimed, basis, cls] of [["derived", "ambiguous-window", "ambiguous"],
    ["derived", "unspecified", "unknown"],
    ["estimated", "invented-basis", "unknown"]])
  add("qa-fix", `d1-${claimed}-on-weak-basis-${basis}`,
    [["utt", "u1"], ["turn", "t1"],
     ["assoc", "utterance-in-turn", "u1", "t1", claimed, basis]],
    { edges: [["utterance-in-turn", "u1", "t1", cls, false]],
      unlinkedTurns: 1 });
// D1: supersede(explicit, weak, deterministic:true) never commits.
for (const [basis, cls] of [["ambiguous-window", "ambiguous"],
    ["unspecified", "unknown"], ["code-turn-window", "ambiguous"],
    ["invented-basis", "unknown"], ["", "unknown"]])
  add("qa-fix", `d1-supersede-explicit-weak-${basis || "empty"}`,
    [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2" }],
     ["supersede", "$1", "$0", "recognition-revision", "explicit", basis, true]],
    { revisionStates: { $0: "committed", $1: "committed" },
      edges: [["revision-supersedes", "$1", "$0", cls, false]],
      counters: { unsupportedCorrectionsUncommitted: 1,
        unsupportedCorrectionsCommitted: 0 } });
// D1: deterministic flag does not rescue a non-deterministic basis.
for (const [basis, cls, committed] of [
    ["code-turn-window", "derived", true],
    ["ambiguous-window", "ambiguous", false],
    ["unspecified", "unknown", false]])
  add("qa-fix", `d1-supersede-derived-deterministic-${basis}`,
    [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
     ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2" }],
     ["supersede", "$1", "$0", "recognition-revision", "derived", basis, true]],
    { revisionStates: { $0: "committed" },
      edges: [["revision-supersedes", "$1", "$0", cls, committed]],
      counters: { unsupportedCorrectionsUncommitted: 1 } });
// D3: error/empty create no revision, no ghost turn.
add("qa-fix", "d3-error-no-revision-no-ghost-turn",
  [["event", { kind: "error", nativeTurnId: "n1", nativeEventId: "e1" }]],
  { unlinkedTurns: 0, counters: { providerErrorEvents: 1 } });
add("qa-fix", "d3-empty-no-revision-no-ghost-turn",
  [["event", { kind: "empty", nativeTurnId: "n1", nativeEventId: "e1" }]],
  { unlinkedTurns: 0, counters: { providerEmptyEvents: 1 } });
add("qa-fix", "d3-error-on-known-turn-then-final-commits",
  [["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e1" }],
   ["event", { kind: "error", nativeTurnId: "n1", nativeEventId: "e2" }],
   ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e3" }]],
  { revisionStates: { $0: "provisional", $2: "committed" },
    counters: { providerErrorEvents: 1 } });
add("qa-fix", "d3-duplicate-empty-deduped",
  [["event", { kind: "empty", nativeTurnId: "n1", nativeEventId: "e1" }],
   ["event", { kind: "empty", nativeTurnId: "n1", nativeEventId: "e1" }]],
  { counters: { providerEmptyEvents: 1, duplicateEventsBlocked: 1 } });
// D6: out-of-order lineage resolves via bounded pending set.
add("qa-fix", "d6-turn-before-utterance",
  [["turn", "t1", "nat1", "other", 1, "live", ["u1"], "explicit", "provider-native-id"],
   ["utt", "u1"]],
  { edges: [["utterance-in-turn", "u1", "t1", "explicit", true]],
    unlinkedTurns: 0, counters: { pendingLineageResolved: 1 } });
add("qa-fix", "d6-utterance-before-span",
  [["utt", "u1", "other", 1, "groq", ["s1"], "derived", "code-turn-window"],
   ["span", "s1", "other", 1, "groq"]],
  { edges: [["span-in-utterance", "s1", "u1", "derived", true]],
    counters: { pendingLineageResolved: 1 } });
add("qa-fix", "d6-output-before-turn",
  [["output", "o1", "other", 1, "live", [], ["t1"], [], ["me"]],
   ["turn", "t1", "nat1"]],
  { edges: [["turn-in-output", "t1", "o1", "derived", true]],
    counters: { pendingLineageResolved: 1 } });
add("qa-fix", "d6-provider-event-utterance-declared-later",
  [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1",
      utteranceIds: ["u1"], evidenceClass: "derived", basis: "code-turn-window" }],
   ["utt", "u1"]],
  { edges: [["utterance-in-turn", "u1", "turn-g1-other-1", "derived", true]],
    unlinkedTurns: 0, counters: { pendingLineageResolved: 1 } });
add("qa-fix", "d6-supersede-native-target-declared-later",
  [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2",
      supersedesNativeEventId: "e1" }],
   ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }]],
  { revisionStates: { $0: "committed", $1: "superseded" },
    counters: { pendingLineageResolved: 1 } });
add("qa-fix", "d6-associate-before-both-nodes",
  [["assoc", "utterance-in-turn", "u1", "t1", "explicit", "explicit-annotation"],
   ["utt", "u1"], ["turn", "t1"]],
  { edges: [["utterance-in-turn", "u1", "t1", "explicit", true]],
    unlinkedTurns: 0, counters: { pendingLineageResolved: 1 } });
// D7: ID collisions rejected + counted.
add("qa-fix", "d7-collision-kind",
  [["span", "x1"], ["utt", "x1"]],
  { counters: { idCollisionsRejected: 1 } });
add("qa-fix", "d7-collision-participant",
  [["utt", "x1", "alice", 1, "live"], ["turn", "x1", "nat1", "bob", 1, "live"]],
  { counters: { idCollisionsRejected: 1 } });
add("qa-fix", "d7-collision-generation",
  [["span", "x1", "other", 1, "live"], ["span", "x1", "other", 2, "live"]],
  { counters: { idCollisionsRejected: 1 } });
add("qa-fix", "d7-collision-native-turn-remap",
  [["turn", "t1", "nat1"], ["turn", "t2", "nat1"]],
  { counters: { idCollisionsRejected: 1 } });
// D7: per-generation listener nodes; reconnect listener edges work.
add("qa-fix", "d7-listener-per-generation",
  [["output", "o1", "other", 1, "live", [], [], [], ["me"]],
   ["output", "o2", "other", 2, "live", [], [], [], ["me"]]],
  { edges: [["output-to-listener", "o1", "listener:g1:me", "derived", true],
      ["output-to-listener", "o2", "listener:g2:me", "derived", true]] });
add("qa-fix", "d7-reconnect-render-upgrades-only-new-generation",
  [["output", "o1", "other", 1, "live", [], [], [], ["me"]],
   ["output", "o2", "other", 2, "live", [], [], [], ["me"]],
   ["render", "o2", null, "me", "graph-rendered"]],
  { edges: [["output-to-listener", "o1", "listener:g1:me", "derived", true],
      ["output-to-listener", "o2", "listener:g2:me", "explicit", true]] });
// D8: partial render never upgrades to explicit/verified.
add("qa-fix", "d8-partial-render-stays-derived",
  [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
   ["output", "o1", "other", 1, "live", ["$0"], [], [], ["me"]],
   ["render", "o1", null, "me", "partial"]],
  { edges: [["output-to-listener", "o1", "listener:g1:me", "derived", true]],
    listenerStates: { "$0@me": "pending" } });
// D8: ghost renders rejected + counted, never graph-rendered.
add("qa-fix", "d8-ghost-render-unknown-output",
  [["render", "o-ghost", null, "me", "graph-rendered"]],
  { absentEdges: [["output-to-listener", "o-ghost", "listener:g1:me"]],
    counters: { ghostRendersRejected: 1 } });
add("qa-fix", "d8-ghost-render-unknown-revision",
  [["output", "o1", "other", 1, "live", [], [], [], ["me"]],
   ["render", "o1", "rev-ghost", "me", "graph-rendered"]],
  { edges: [["output-to-listener", "o1", "listener:g1:me", "derived", true]],
    counters: { ghostRendersRejected: 1 } });
add("qa-fix", "d8-ghost-render-revision-not-in-output",
  [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
   ["output", "o1", "other", 1, "live", [], [], [], ["me"]],
   ["render", "o1", "$0", "me", "graph-rendered"]],
  { edges: [["output-to-listener", "o1", "listener:g1:me", "derived", true]],
    listenerStates: { "$0@me": "unresolved" },
    counters: { ghostRendersRejected: 1 } });
add("qa-fix", "d8-ghost-render-neither-output-nor-revision",
  [["render", null, null, "me", "graph-rendered"]],
  { counters: { ghostRendersRejected: 1 } });
// D8: cancelled/provisional cannot supersede committed.
add("qa-fix", "d8-provisional-cannot-supersede-committed",
  [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
   ["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e2" }],
   ["supersede", "$1", "$0", "recognition-revision", "explicit", "provider-supersedes-id"]],
  { revisionStates: { $0: "committed", $1: "provisional" },
    counters: { unsupportedCorrectionsUncommitted: 1 } });
add("qa-fix", "d8-cancelled-cannot-supersede-committed",
  [["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e1" }],
   ["event", { kind: "cancelled", nativeTurnId: "n1", nativeEventId: "e2" }],
   ["supersede", "$1", "$0", "recognition-revision", "explicit", "provider-supersedes-id"]],
  { revisionStates: { $0: "committed", $1: "cancelled" },
    counters: { unsupportedCorrectionsUncommitted: 1 } });
add("qa-fix", "d8-provisional-supersedes-provisional",
  [["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e1" }],
   ["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e2" }],
   ["supersede", "$1", "$0", "recognition-revision", "explicit", "provider-supersedes-id"]],
  { revisionStates: { $0: "superseded", $1: "provisional" } });
// D8: coverage arithmetic + canonical groq path.
add("qa-fix", "d8-coverage-unknown-is-edges-only",
  [["event", { kind: "final", textLength: 5 }]],
  { unlinkedTurns: 1,
    coverage: { live: { derived: 1, unknown: 0, explicit: 0 } } });
add("qa-fix", "d8-groq-transcribe-canonical-path",
  [["event", { kind: "final", provider: "groq-transcribe",
      nativeTurnId: "n1", nativeEventId: "e1" }],
   ["output", "o1", "other", 1, "groq", [], ["turn-g1-other-1"], [], ["me"]]],
  { coverage: { groq: { explicit: 1, derived: 2, unknown: 0 } } });
// D4: caps reject-and-mark (renders / edge history / pending).
add("qa-fix", "d4-render-cap-overflow",
  [["output", "o1", "other", 1, "live", [], [], [], ["me"]],
   ["output", "o2", "other", 1, "live", [], [], [], ["me"]],
   ["render", "o1", null, "me", "graph-rendered"],
   ["render", "o2", null, "me", "graph-rendered"]],
  { edges: [["output-to-listener", "o1", "listener:g1:me", "explicit", true],
      ["output-to-listener", "o2", "listener:g1:me", "derived", true]],
    counters: { overflowRenders: 1 } },
  { renderCap: 1 });
add("qa-fix", "d4-edge-history-cap-overflow",
  [["utt", "u1"], ["turn", "t1"],
   ["assoc", "utterance-in-turn", "u1", "t1", "ambiguous", "ambiguous-window"],
   ["assoc", "utterance-in-turn", "u1", "t1", "explicit", "explicit-annotation"],
   ["assoc", "utterance-in-turn", "u1", "t1", "explicit", "explicit-annotation"]],
  { edges: [["utterance-in-turn", "u1", "t1", "explicit", true]],
    counters: { overflowEdgeHistory: 1, duplicateAssociationsBlocked: 1 } },
  { edgeHistoryCap: 2 });
add("qa-fix", "d4-pending-cap-overflow",
  [["assoc", "utterance-in-turn", "u1", "t1", "explicit", "explicit-annotation"],
   ["assoc", "utterance-in-turn", "u2", "t2", "explicit", "explicit-annotation"]],
  { counters: { overflowPending: 1, rejectedInvalid: 1 } },
  { pendingCap: 1 });
// D4: partial coalescing (page-shaped traffic).
add("qa-fix", "d4-partials-coalesce-per-turn",
  [["event", { kind: "partial", turnId: "t-code", channel: "heard", textLength: 2 }],
   ["event", { kind: "partial", turnId: "t-code", channel: "heard", textLength: 5 }],
   ["event", { kind: "partial", turnId: "t-code", channel: "heard", textLength: 9 }],
   ["event", { kind: "final", turnId: "t-code", channel: "heard", textLength: 11 }]],
  { revisionStates: { $0: "provisional", $3: "committed" },
    counters: { coalescedPartials: 2 } });
add("qa-fix", "d4-partials-do-not-coalesce-across-channels",
  [["event", { kind: "partial", turnId: "t-code", channel: "heard", textLength: 2 }],
   ["event", { kind: "partial", turnId: "t-code", channel: "translated", textLength: 3 }],
   ["event", { kind: "partial", turnId: "t-code", channel: "heard", textLength: 6 }]],
  { counters: { coalescedPartials: 1 } });
// D2 graph-level: error/render after End rejected, not applied.
add("qa-fix", "d2-error-after-end-rejected",
  [["lifecycle", "end", "other", 1, "live"],
   ["event", { kind: "error", nativeTurnId: "n1", nativeEventId: "e1" }]],
  { counters: { rejectedAfterEnd: 1, providerErrorEvents: 0 } });
add("qa-fix", "d2-render-after-end-rejected",
  [["output", "o1", "other", 1, "live", [], [], [], ["me"]],
   ["lifecycle", "end", "other", 1, "live"],
   ["render", "o1", null, "me", "graph-rendered"]],
  { edges: [["output-to-listener", "o1", "listener:g1:me", "derived", true]],
    counters: { rejectedAfterEnd: 1, ghostRendersRejected: 0 } });


const FAMILY_COUNTS = { explicit: 12, "split-merge": 12, "partial-final": 12,
  corrections: 14, simultaneous: 12, "out-of-order-duplicate": 10,
  "missing-ids": 12, ambiguous: 12, "listener-divergence": 10,
  "reconnect-cancel-end": 8, contradictory: 6, "qa-fix": 49 };
check("fixture census: 120 spec + 49 QA-fix = 169 with family counts", () => {
  assert.equal(FIXTURES.length, 169);
  for (const [family, n] of Object.entries(FAMILY_COUNTS))
    assert.equal(FIXTURES.filter((f) => f.family === family).length, n, family);
});
for (const fx of FIXTURES)
  check(`fixture ${fx.family}: ${fx.name}`, () => verifyFixture(fx));

/* ---- targeted invariants beyond fixtures ---- */
check("decision history retained across resolution + repetition", () => {
  const g = new J.TurnGraph();
  g.declareUtterance({ utteranceId: "u1", participantId: "other", generation: 1, provider: "live" });
  g.declareTurn({ turnId: "t1", participantId: "other", generation: 1, provider: "live" });
  g.associate({ kind: "utterance-in-turn", fromId: "u1", toId: "t1", evidenceClass: "ambiguous", basis: "ambiguous-window" });
  g.associate({ kind: "utterance-in-turn", fromId: "u1", toId: "t1", evidenceClass: "ambiguous", basis: "ambiguous-window" });
  g.associate({ kind: "utterance-in-turn", fromId: "u1", toId: "t1", evidenceClass: "explicit", basis: "explicit-annotation" });
  const e = g.edge("utterance-in-turn", "u1", "t1");
  assert.equal(e.history.length, 3);
  assert.deepEqual(e.history.map((h) => h.outcome),
    ["created", "repetition-deduped", "resolved"]);
  assert.equal(e.history[0].evidenceClass, "ambiguous");
});
check("confidence capped by class", () => {
  const g = new J.TurnGraph();
  g.declareUtterance({ utteranceId: "u1", participantId: "other", generation: 1 });
  g.declareTurn({ turnId: "t1", participantId: "other", generation: 1, provider: "live" });
  const e = g.associate({ kind: "utterance-in-turn", fromId: "u1", toId: "t1",
    evidenceClass: "estimated", basis: "code-turn-window", confidence: 0.99 });
  assert.ok(e.confidence <= 0.6);
});
check("normalizeProviderEvent preserves native ids/partials/cancel", () => {
  const ev = J.normalizeProviderEvent({ provider: "live", participantId: "p",
    generation: 2, type: "cancelled", providerTurnId: "pt", eventId: "ev",
    finished: false, providerTimestampMs: 42, textLength: 3 });
  assert.equal(ev.kind, "cancelled");
  assert.equal(ev.nativeTurnId, "pt");
  assert.equal(ev.nativeEventId, "ev");
  assert.equal(ev.providerMonoMs, 42);
});
check("bounded caps reject-and-mark overflow", () => {
  const g = new J.TurnGraph({ nodeCap: 5, edgeCap: 3, revisionCap: 2 });
  for (let i = 0; i < 10; i++)
    g.declareSpan({ spanId: `s${i}`, participantId: "other", generation: 1 });
  assert.ok(g.overflowNodes > 0);
  assert.ok(g.snapshot().markers.some((m) => m.kind === "node-overflow"));
  assert.equal(g.summary().audioRetained, false);
  assert.equal(g.summary().textRetained, false);
});
check("D5 replay past event cap explicitly not faithful", () => {
  const g = new J.TurnGraph({ eventCap: 3 });
  for (let i = 0; i < 6; i++)
    g.declareSpan({ spanId: `s${i}`, participantId: "other", generation: 1 });
  assert.ok(g.overflowEvents > 0);
  assert.equal(g.exportLogMeta().faithful, false);
  assert.match(g.exportLogMeta().scope, /NOT-replay-faithful/);
  assert.equal(g.summary().replayFaithful, false);
  assert.equal(g.snapshot().replay.faithful, false);
  assert.ok(g.snapshot().markers.some((m) => m.kind === "event-log-overflow"));
  const within = new J.TurnGraph();
  within.declareSpan({ spanId: "s1", participantId: "other", generation: 1 });
  assert.equal(within.exportLogMeta().faithful, true);
  assert.deepEqual(J.replayTurnGraph(within.exportLog()).snapshot(),
    within.snapshot());
});
check("D8 uncommittedCorrections from counter incl estimated", () => {
  const g = new J.TurnGraph();
  const a = g.noteProviderEvent(J.normalizeProviderEvent({ provider: "live",
    participantId: "other", generation: 1, kind: "final",
    nativeTurnId: "n1", nativeEventId: "e1" }));
  const b = g.noteProviderEvent(J.normalizeProviderEvent({ provider: "live",
    participantId: "other", generation: 1, kind: "final",
    nativeTurnId: "n1", nativeEventId: "e2" }));
  g.supersede({ newRevisionId: b.revisionId, oldRevisionId: a.revisionId,
    correctionKind: "recognition-revision", evidenceClass: "estimated",
    basis: "code-turn-window" });
  assert.equal(g.summary().uncommittedCorrections, 1);
  assert.equal(g.gaps().uncommittedCorrections.length, 1);
  assert.equal(g.revision(a.revisionId).state, "committed");
});
check("D8 coverage arithmetic + canonical groq path", () => {
  const g = new J.TurnGraph();
  g.noteProviderEvent(J.normalizeProviderEvent({ provider: "groq-transcribe",
    participantId: "other", generation: 1, kind: "final",
    nativeTurnId: "n1", nativeEventId: "e1" }));
  const cov = g.coverageByPath();
  assert.equal(cov["groq-transcribe"], undefined);
  assert.equal(Object.values(cov.groq.edgesByClass).reduce((x, y) => x + y, 0),
    cov.groq.totalEdges);
  assert.equal(cov.groq.unlinkedTurns, 1);
});
check("D4 page-shaped 60-min partials coalesce, zero overflow, replay identical", () => {
  const g = new J.TurnGraph();
  for (let sec = 0; sec < 3600; sec++) {
    const provider = sec % 2 ? "live" : "groq";
    for (let k = 0; k < 10; k++)
      g.noteProviderEvent(J.normalizeProviderEvent({ provider,
        participantId: "other", generation: 1, kind: "partial",
        channel: "heard", turnId: `code-${sec}`, textLength: k + 1 }));
    const fin = g.noteProviderEvent(J.normalizeProviderEvent({ provider,
      participantId: "other", generation: 1, kind: "final",
      channel: "heard", turnId: `code-${sec}`, textLength: 12 }));
    const out = g.declareOutput({ participantId: "other", generation: 1,
      provider, revisionIds: [fin.revisionId], listenerIds: ["me"] });
    g.noteRender({ outputId: out, listenerId: "me", state: "graph-rendered" });
  }
  const s = g.summary();
  assert.equal(s.coalescedPartials, 3600 * 9);
  assert.equal(s.revisions, 7200);
  assert.deepEqual([s.overflow.nodes, s.overflow.edges, s.overflow.revisions,
    s.overflow.renders, s.overflow.events], [0, 0, 0, 0, 0]);
  assert.equal(s.replayFaithful, true);
  assert.deepEqual(J.replayTurnGraph(g.exportLog()).snapshot(), g.snapshot(),
    "coalesced-partial replay identical");
});
check("deterministic replay identical", () => {
  const g = new J.TurnGraph();
  runOps(g, [["span", "s1"], ["utt", "u1", "other", 1, "groq", ["s1"]],
    ["event", { kind: "partial", nativeTurnId: "n1", nativeEventId: "e1", provider: "groq", utteranceIds: ["u1"], evidenceClass: "derived", basis: "code-turn-window" }],
    ["event", { kind: "final", nativeTurnId: "n1", nativeEventId: "e2", provider: "groq" }],
    ["output", "o1", "other", 1, "groq", [], ["turn-g1-other-1"], [], ["me"]],
    ["render", "o1", null, "me", "graph-rendered"]]);
  const replayed = J.replayTurnGraph(g.exportLog());
  assert.deepEqual(replayed.snapshot(), g.snapshot());
});
check("60-min synthetic bounded memory, zero overflow", () => {
  const g = new J.TurnGraph();
  for (let sec = 0; sec < 3600; sec++) {
    const provider = sec % 2 ? "live" : "groq";
    g.noteProviderEvent(J.normalizeProviderEvent({ provider,
      participantId: "other", generation: 1, kind: "partial",
      nativeTurnId: `n${sec}`, nativeEventId: `p${sec}`, textLength: 4 }));
    const fin = g.noteProviderEvent(J.normalizeProviderEvent({ provider,
      participantId: "other", generation: 1, kind: "final",
      nativeTurnId: `n${sec}`, nativeEventId: `f${sec}`, textLength: 9 }));
    const out = g.declareOutput({ participantId: "other", generation: 1,
      provider, revisionIds: [fin.revisionId], listenerIds: ["me"] });
    g.noteRender({ outputId: out, listenerId: "me", state: "graph-rendered" });
  }
  const s = g.summary();
  assert.equal(s.overflow.nodes, 0);
  assert.equal(s.overflow.edges, 0);
  assert.equal(s.overflow.revisions, 0);
  assert.ok(s.nodes <= s.caps.nodeCap && s.edges <= s.caps.edgeCap);
  assert.ok(g.snapshot().edges.length <= 500, "snapshot projection bounded");
  const cov = g.coverageByPath();
  assert.equal(cov.live.unlinkedTurns, 1800); // Live unlinked preserved
  assert.equal(cov.groq.unlinkedTurns, 1800);
});

/* ---- randomized lifecycle >=20,000 iterations ---- */
check("randomized lifecycle 20000 iterations, invariants hold", () => {
  let seed = 0xBADC0DE;
  const rnd = () => { // mulberry32
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  let invariantChecks = 0;
  const CLASSES = ["explicit", "derived", "estimated", "ambiguous", "unknown"];
  const BASES = ["provider-native-id", "code-turn-id", "explicit-annotation",
    "code-turn-window", "ambiguous-window", "timestamp-proximity",
    "transcript-similarity", "arrival-order", "render-ack",
    "unspecified", "invented-basis", "", "provider-supersedes-id"];
  let ambiguousBasisCommitted = 0;
  for (let iter = 0; iter < 20000; iter++) {
    const g = new J.TurnGraph();
    const participants = ["alice", "bob"];
    const revIds = [];
    for (let step = 0; step < 14; step++) {
      const p = pick(participants), gen = pick([1, 1, 2]);
      const provider = pick(["live", "groq"]);
      const action = Math.floor(rnd() * 7);
      if (action === 0) g.declareSpan({ spanId: `s${step}`, participantId: p, generation: gen, provider });
      else if (action === 1) g.declareUtterance({ utteranceId: `u${step}`,
        participantId: p, generation: gen, provider,
        spanIds: [`s${Math.floor(rnd() * 14)}`],
        evidenceClass: pick(CLASSES), basis: pick(BASES) });
      else if (action === 2) {
        const r = g.noteProviderEvent(J.normalizeProviderEvent({ provider,
          participantId: p, generation: gen,
          kind: pick(["partial", "final", "final", "cancelled", "error", "empty"]),
          nativeTurnId: rnd() < 0.7 ? `n${Math.floor(rnd() * 4)}` : null,
          nativeEventId: rnd() < 0.8 ? `e${Math.floor(rnd() * 20)}` : null,
          utteranceIds: rnd() < 0.5 ? [`u${Math.floor(rnd() * 14)}`] : [],
          evidenceClass: pick(CLASSES), basis: pick(BASES), textLength: 5 }));
        if (r.revisionId) revIds.push(r.revisionId);
      } else if (action === 3 && revIds.length >= 2) {
        g.supersede({ newRevisionId: pick(revIds), oldRevisionId: pick(revIds),
          correctionKind: pick(CORRECTION_KINDS),
          evidenceClass: pick(CLASSES), basis: pick(BASES),
          deterministic: rnd() < 0.5 });
      } else if (action === 4) {
        const out = g.declareOutput({ participantId: p, generation: gen,
          provider, revisionIds: revIds.slice(-1), listenerIds: ["me", "peer2"],
          evidenceClass: pick(CLASSES), basis: pick(BASES) });
        if (out) g.noteRender({ outputId: out, listenerId: pick(["me", "peer2"]),
          state: pick(["pending", "partial", "graph-rendered", "unknown"]) });
      } else if (action === 5) {
        g.associate({ kind: "utterance-in-turn",
          fromId: `u${Math.floor(rnd() * 14)}`,
          toId: `turn-g${gen}-${p}-${1 + Math.floor(rnd() * 4)}`,
          evidenceClass: pick(CLASSES), basis: pick(BASES) });
      } else {
        g.noteLifecycle({ kind: pick(["end", "reconnect", "telemetry-gap"]),
          participantId: p, generation: gen, provider });
      }
    }
    const nodes = new Map(g.allNodes().map((n) => [n.id, n]));
    const keys = new Set();
    for (const e of g.allEdges()) {
      invariantChecks++;
      assert.ok(!keys.has(e.key), "duplicate association");
      keys.add(e.key);
      if (e.verified) {
        assert.equal(e.evidenceClass, "explicit", "false verified");
        assert.ok(["provider-native-id", "code-turn-id",
          "explicit-annotation", "render-ack", "provider-supersedes-id"]
          .includes(e.basis), `verified on basis ${e.basis}`);
        if (e.basis === "render-ack")
          assert.equal(e.kind, "output-to-listener");
      }
      const from = nodes.get(e.fromId), to = nodes.get(e.toId);
      assert.equal(from.generation, to.generation, "cross-generation edge");
      if (e.kind !== "output-to-listener")
        assert.equal(from.participantId, to.participantId, "cross-speaker edge");
      assert.ok(e.history.length >= 1, "history present");
      const cap = { explicit: 1, derived: 0.95, estimated: 0.6,
        ambiguous: 0.4, unknown: 0 }[e.evidenceClass];
      assert.ok(e.confidence <= cap + 1e-9, "confidence cap");
      if (e.committed && ["ambiguous-window", "unspecified",
          "invented-basis", "", "timestamp-proximity", "arrival-order",
          "transcript-similarity"].includes(e.basis))
        ambiguousBasisCommitted += 1;
      assert.ok(!(e.committed && e.basis === "ambiguous-window"),
        "ambiguous-basis committed must be 0");
    }
    for (const rev of g.allRevisions()) {
      invariantChecks++;
      if (rev.state === "superseded") {
        const e = g.allEdges().find((x) =>
          x.kind === "revision-supersedes" && x.toId === rev.revisionId &&
          x.committed && (x.evidenceClass === "explicit" ||
            x.evidenceClass === "derived"));
        assert.ok(e, "superseded without supported correction");
      }
    }
    assert.equal(g.historyOverwritten, 0);
    assert.equal(g.unsupportedCorrectionsCommitted, 0);
    if (iter % 2000 === 0) {
      const replayed = J.replayTurnGraph(g.exportLog());
      assert.deepEqual(replayed.snapshot(), g.snapshot(),
        "deterministic replay identical");
    }
  }
  console.log(`  randomized invariant checks: ${invariantChecks}` +
    `, ambiguous-basis committed: ${ambiguousBasisCommitted}`);
  assert.equal(ambiguousBasisCommitted, 0);
  assert.ok(invariantChecks > 100000);
});

/* ---- facade + wiring pins ---- */
check("facade: flag-off no-op, flag-on graph in snapshot, stale gen rejected", () => {
  const off = new J.JtceObservable(false, { roomId: "r", generation: 1 });
  off.noteTurnGraphEvent({ type: "provider-event", event: J.normalizeProviderEvent(
    { provider: "live", participantId: "other", generation: 1, kind: "final" }) });
  assert.equal(off.snapshot(), null);
  const on = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  on.start("me");
  on.noteTurnGraphEvent({ type: "provider-event", event: J.normalizeProviderEvent(
    { provider: "live", participantId: "other", generation: 1, kind: "final",
      nativeTurnId: "n1", nativeEventId: "e1", textLength: 7 }) });
  on.noteTurnGraphEvent({ type: "provider-event", event: J.normalizeProviderEvent(
    { provider: "live", participantId: "other", generation: 99, kind: "final" }) });
  const snap = on.snapshot();
  assert.equal(snap.turnGraph.summary.unlinkedTurns, 1); // Live unlinked
  assert.equal(snap.staleTurnGraphEvents, 1);
  const covLive = snap.turnGraph.coverageByPath.live;
  assert.equal(Object.values(covLive.edgesByClass).reduce((a, b) => a + b, 0),
    covLive.totalEdges, "coverage class sum = totalEdges");
  assert.equal(covLive.unlinkedTurns, 1, "unlinked reported separately");
});
check("facade D2: after End all turn-graph event types rejected + counted", () => {
  const on = new J.JtceObservable(true, { roomId: "r", generation: 1 });
  on.start("me");
  on.noteTurnGraphEvent({ type: "provider-event", event: J.normalizeProviderEvent(
    { provider: "live", participantId: "other", generation: 1, kind: "partial",
      nativeTurnId: "n1", nativeEventId: "e1", textLength: 4 }) });
  const before = on.snapshot().turnGraph.summary;
  assert.equal(before.revisions, 1);
  on.noteEnd("me");
  // In-flight final, render, and lifecycle after End: all rejected.
  on.noteTurnGraphEvent({ type: "provider-event", event: J.normalizeProviderEvent(
    { provider: "live", participantId: "other", generation: 1, kind: "final",
      nativeTurnId: "n1", nativeEventId: "e2", textLength: 9 }) });
  on.noteTurnGraphEvent({ type: "render", outputId: "o1", listenerId: "me",
    state: "graph-rendered", provider: "live" });
  on.noteTurnGraphEvent({ type: "lifecycle", kind: "reconnect",
    participantId: "other", provider: "live" });
  const snap = on.snapshot();
  assert.equal(snap.staleTurnGraphEvents, 3);
  assert.equal(snap.turnGraph.summary.revisions, 1,
    "dead generation not mutated by in-flight final");
  assert.equal(snap.turnGraph.summary.nodes, before.nodes);
  assert.equal(snap.turnGraph.summary.edges, before.edges);
});
check("wiring pins: page partials+finals, panel, no new provider calls", () => {
  assert.match(page, /noteTurnGraphEvent/);
  assert.match(page, /Turn graph \(R3\)/);
  assert.match(page, /overflow nodes/);
  assert.match(page, /replay-faithful/);
  assert.match(facade, /guard\(`noteTurnGraphEvent:/);
  assert.match(page, /jtceNoteResponse\("live", "heard", text, isFinal === true, meta\?\.turnId, peerId\)/);
  assert.match(page, /jtceNoteResponse\("groq", "translated", text, isFinal === true, meta\?\.turnId, peerId\)/);
  assert.match(facade, /turnGraph: this\.turnGraph\.snapshot\(\)/);
  assert.doesNotMatch(graphSrc, /fetch\(|XMLHttpRequest|WebSocket/);
  assert.doesNotMatch(graphSrc, /nearest.*link|forceLink/i);
});

console.log(`\njtce-turn-graph: ${passed} checks passed (${FIXTURES.length} fixtures + invariants)`);
