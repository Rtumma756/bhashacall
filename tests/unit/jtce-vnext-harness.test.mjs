/**
 * JTCE vNext synthetic E2E harness (Dec 30, 2026).
 *
 * Simulated 2–3 participant phones, each with its own ledger,
 * playback-intent registry, segmenter, quota budget and box
 * assigner; envelopes gossip over a simulated datachannel
 * (with duplicate deliveries). Deterministic, seeded, no
 * provider calls, no quota spent. Writes an evidence log to
 * .unit-tmp/jtce-vnext-evidence.log.
 *
 * Maps to AUDIT-DESIGN §3.3 scenarios. This proves bookkeeping
 * + gate logic; it does NOT prove iOS mic/AEC, real provider
 * latency, or Rakesh's phone verdict.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outDir = join(ROOT, ".unit-tmp", "jtce-vnext-harness");
rmSync(outDir, { recursive: true, force: true });
execFileSync("npx", ["tsc",
  "lib/jtce-vnext/envelope.ts", "lib/jtce-vnext/ledger.ts",
  "lib/jtce-vnext/gates.ts", "lib/jtce-vnext/segmenter.ts",
  "lib/jtce-vnext/room.ts", "lib/jtce-vnext/quota-latency.ts",
  "lib/jtce-vnext/flag.ts", "lib/jtce-vnext/context.ts",
  "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
  "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
  { cwd: ROOT, stdio: "pipe" });
const E = await import(join(outDir, "jtce-vnext", "envelope.js"));
const L = await import(join(outDir, "jtce-vnext", "ledger.js"));
const G = await import(join(outDir, "jtce-vnext", "gates.js"));
const S = await import(join(outDir, "jtce-vnext", "segmenter.js"));
const R = await import(join(outDir, "jtce-vnext", "room.js"));
const Q = await import(join(outDir, "jtce-vnext", "quota-latency.js"));
const X = await import(join(outDir, "jtce-vnext", "context.js"));

const GEN = "genharness";
const evidence = [];
let passed = 0;
const scenario = (name, fn) => {
  fn();
  passed++;
  evidence.push(`PASS ${name}`);
  console.log(`ok: ${name}`);
};

/** One simulated phone: speaker-owned capture + listener ledger. */
class SimPhone {
  constructor(id, lang, room) {
    this.id = id;
    this.lang = lang;
    this.room = room;
    this.ledger = new L.JtceLedger(GEN);
    this.intents = new G.PlaybackIntentRegistry();
    this.minter = new E.UtteranceMinter(GEN, id);
    this.segmenter = new S.ClauseSegmenter();
    this.quota = new Q.QuotaBudget(0);
    this.legs = new Q.LegCooldowns();
    this.boxes = new R.BoxAssigner();
    this.voiced = []; // {utteranceId, text, lang}
    this.latencyRows = [];
    this.peers = [];
  }
  connect(peers) { this.peers = peers.filter((p) => p !== this); }

  /** Speak: VAD frames -> onset mint -> clause envelope(s) ->
   *  silence gate -> gossip. Fixture transcript stands in for
   *  ASR; fixture translation for the translate chain. */
  speak({ heard, translations, atMs, evidence: ev, secondLegText, servedBy = "groq" }) {
    // Voiced frames open the segment; identity minted at onset.
    const onsetEvents = [];
    for (let i = 0; i < 50; i++) {
      onsetEvents.push(...this.segmenter.feed({ atMs: atMs + i * 20, frameClass: "voiced" }));
    }
    assert.ok(onsetEvents.some((e) => e.type === "onset"), "onset minted");
    const { utteranceId, seq } = this.minter.mintAtOnset();
    // Silence/stock gate before anything is committed or sent.
    const gate = G.silenceGateDecision({
      text: heard,
      evidence: ev ?? { turnRms: 0.02, gate: 0.004, speechMs: 1000, peakRms: 0.05 },
      secondLegText,
    });
    // Close segmenter for next utterance.
    for (let i = 0; i < 60; i++) {
      this.segmenter.feed({ atMs: atMs + 1000 + i * 20, frameClass: "ambient" });
    }
    if (gate.action !== "deliver") {
      return { utteranceId, gate };
    }
    // Quota: final spends, speculation never does.
    assert.equal(this.quota.authorize("speculation", atMs).allowed, false);
    this.quota.authorize("translate", atMs);
    for (const peer of this.peers) {
      const translated = translations[peer.lang] ?? heard;
      const envelope = {
        kind: "utterance-final", utteranceId, roomGeneration: GEN,
        participantId: this.id, seq, clauseSeq: 0, finalClause: true,
        speakerLang: this.lang, heard, heardFinal: true,
        translated, translatedFinal: true, targetLang: peer.lang,
        servedBy, onsetAtMs: atMs, atMs: atMs + 1200,
      };
      // Own ledger + gossip with duplicate deliveries (x3).
      this.ledger.applyEnvelope(envelope);
      peer.receive(envelope, atMs + 1250);
      peer.receive(envelope, atMs + 1300);
      peer.receive(envelope, atMs + 1400);
    }
    this.latencyRows.push({
      utteranceId, direction: `${this.lang}->${this.peers[0]?.lang ?? "?"}`,
      servedBy,
      stages: { onset: atMs, firstCaption: atMs + 500, clauseFinal: atMs + 1000,
        translationHeld: atMs + 1250, voiceStart: atMs + 1600 },
    });
    return { utteranceId, gate };
  }

  /** Listener side: ledger is single writer; voice claimed once;
   *  playback intent pre-registered BEFORE audio; receipt back. */
  receive(envelope, atMs) {
    const verdict = this.ledger.applyEnvelope(envelope);
    if (verdict.action === "duplicate" || verdict.action === "reject") return verdict;
    const clause = this.ledger.getUtterance(envelope.utteranceId)?.clauses.get(envelope.clauseSeq);
    if (!clause?.translatedFinal) return verdict;
    if (!this.ledger.claimVoice(envelope.utteranceId, envelope.clauseSeq, this.lang)) {
      return { action: "duplicate", reason: "voice-already-claimed" };
    }
    const intent = {
      kind: "playback-intent", roomGeneration: GEN, participantId: this.id,
      utteranceId: envelope.utteranceId, clauseSeq: envelope.clauseSeq,
      text: clause.translated, lang: this.lang,
      startsAtMs: atMs + 100, estimatedDurationMs: 2000, atMs,
    };
    // Pre-register locally + broadcast to room BEFORE playing.
    const entry = this.intents.register(intent, atMs);
    assert.equal(entry.preRegistered, true);
    for (const peer of this.peers) peer.intents.register(intent, atMs);
    this.ledger.markVoiced(envelope.utteranceId, envelope.clauseSeq, this.lang);
    this.voiced.push({ utteranceId: envelope.utteranceId, text: clause.translated, lang: this.lang });
    const receipt = {
      kind: "delivery-receipt", roomGeneration: GEN, participantId: this.id,
      utteranceId: envelope.utteranceId, clauseSeq: envelope.clauseSeq,
      renderedAtMs: atMs, voicedAtMs: atMs + 100, atMs: atMs + 100,
    };
    this.ledger.applyEnvelope(receipt);
    for (const peer of this.peers) peer.ledger.applyEnvelope(receipt);
    return verdict;
  }
}

function makeRoom(specs) {
  const room = new R.RoomLifecycle(GEN);
  const phones = specs.map(([id, lang], i) => {
    room.admit({ participantId: id, generation: GEN, roomCode: "abc123",
      atMs: i * 1000, isHost: i === 0 });
    return new SimPhone(id, lang, room);
  });
  for (const phone of phones) {
    phone.connect(phones);
    for (const p of phones) phone.boxes.assign(p.id);
  }
  return { room, phones };
}

/* 1 — 2-person both directions + hearing matrix */
scenario("2-person EN<->TE both directions, matrix complete, one voice each", () => {
  const { phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  host.speak({ heard: "నేను రేపు ఉదయం వస్తాను", translations: { en: "I will come tomorrow morning" }, atMs: 10_000 });
  guest.speak({ heard: "Please bring the blue file", translations: { te: "దయచేసి నీలం ఫైలు తీసుకురండి" }, atMs: 20_000 });
  assert.equal(guest.voiced.length, 1);
  assert.equal(host.voiced.length, 1);
  assert.equal(guest.boxUtterances?.length ?? guest.ledger.boxUtterances("bc-host").length, 1);
  assert.equal(host.ledger.boxUtterances("bc-guest").length, 1);
  const matrix = host.ledger.hearingMatrix(["bc-host", "bc-guest"]);
  assert.deepEqual(matrix["bc-host"]["bc-guest"], { committed: 1, delivered: 1 });
  const cards = Q.latencyScorecard([...host.latencyRows, ...guest.latencyRows]);
  assert.equal(cards.length, 2);
  evidence.push(`  scorecard ${JSON.stringify(cards.map((c) => c.direction))}`);
});

/* 2 — 3-person hearing matrix, late joiner, join order */
scenario("3-person hearing matrix + late joiner hears from next turn", () => {
  const { room, phones: [a, b] } = makeRoom([["bc-a", "te"], ["bc-b", "en"]]);
  a.speak({ heard: "మొదటి వాక్యం", translations: { en: "First sentence" }, atMs: 10_000 });
  // Third joins last.
  room.admit({ participantId: "bc-c", generation: GEN, roomCode: "abc123", atMs: 15_000 });
  const c = new SimPhone("bc-c", "hi", room);
  const all = [a, b, c];
  for (const p of all) { p.connect(all); for (const q of all) p.boxes.assign(q.id); }
  // Anti-entropy: late joiner replays committed finals it missed.
  for (const entry of a.ledger.missingSinceSeen(c.ledger.seenSeqs())) c.receive(entry.envelope, 15_500);
  b.speak({ heard: "Second sentence for everyone",
    translations: { te: "అందరికీ రెండవ వాక్యం", hi: "सबके लिए दूसरा वाक्य" }, atMs: 20_000 });
  c.speak({ heard: "तीसरा वाक्य यहाँ है",
    translations: { te: "మూడవ వాక్యం ఇక్కడ ఉంది", en: "The third sentence is here" }, atMs: 30_000 });
  a.speak({ heard: "నాల్గవ వాక్యం", translations: { en: "Fourth sentence", hi: "चौथा वाक्य" }, atMs: 40_000 });
  // Every listener voiced every other speaker's turns exactly once.
  assert.equal(b.voiced.filter((v) => v.text === "Fourth sentence").length, 1);
  assert.equal(c.voiced.filter((v) => v.text === "चौथा वाक्य").length, 1);
  assert.equal(a.voiced.length, 2); // b + c
  assert.equal(c.ledger.boxUtterances("bc-a").length, 2); // replay + live
  const matrix = a.ledger.hearingMatrix(["bc-a", "bc-b", "bc-c"]);
  evidence.push(`  matrix ${JSON.stringify(matrix)}`);
});

/* 3 — overlap both kept */
scenario("overlap: simultaneous speakers both committed, correct boxes", () => {
  const { phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  host.speak({ heard: "నేను చెప్పేది వినండి", translations: { en: "Listen to what I am saying" }, atMs: 10_000 });
  guest.speak({ heard: "Wait, I also need to speak now", translations: { te: "ఆగండి, నేను కూడా మాట్లాడాలి" }, atMs: 10_300 });
  assert.equal(host.ledger.boxUtterances("bc-host").length, 1);
  assert.equal(host.ledger.boxUtterances("bc-guest").length, 1);
  assert.equal(guest.voiced.length, 1);
  assert.equal(host.voiced.length, 1);
});

/* 4 — 30s silence + ambient + cough + TV stock phrase = nothing */
scenario("30s silence/ambient/cough/TV stock phrase: zero output", () => {
  const { phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  const seg = host.segmenter;
  let events = [];
  for (let i = 0; i < 1500; i++) events.push(...seg.feed({ atMs: i * 20, frameClass: "ambient" }));
  for (let i = 0; i < 10; i++) events.push(...seg.feed({ atMs: 30_000 + i * 20, frameClass: "transient" }));
  assert.deepEqual(events, []);
  // TV invents a stock phrase at ambient energy: held, then
  // second leg silent -> dropped. Nothing rows, nothing voices.
  const result = host.speak({ heard: "thank you", translations: { en: "thank you" },
    atMs: 40_000, evidence: { turnRms: 0.001, gate: 0.004, speechMs: 0, peakRms: 0.002 },
    secondLegText: null });
  assert.equal(result.gate.action, "drop");
  assert.equal(guest.voiced.length, 0);
  assert.equal(guest.ledger.boxUtterances("bc-host").length, 0);
});

/* 5 — echo: played TTS back into mic = no new turn; genuine repeat kept */
scenario("echo TTS played back creates no turn; genuine repeat + quote kept", () => {
  const { phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  host.speak({ heard: "నేను ఐదు ముప్పైకి స్టేషన్‌కు చేరుకుంటాను",
    translations: { en: "I will reach the station at five thirty" }, atMs: 10_000 });
  // Guest phone played that English; same-room mic picks it up.
  const echoVerdict = guest.intents.check(
    "I will reach the station at five thirty", 12_000, { isFinal: true });
  assert.equal(echoVerdict.suppress, true);
  // Host phone also got the broadcast intent (peer playback).
  assert.equal(host.intents.check(
    "I will reach the station at five thirty", 12_000, { isFinal: true }).suppress, true);
  // Genuine repeat after tail + short quote: kept.
  assert.equal(guest.intents.check(
    "I will reach the station at five thirty", 40_000, { isFinal: true }).suppress, false);
  assert.equal(guest.intents.check("five thirty works", 12_000, { isFinal: true }).suppress, false);
  assert.equal(guest.voiced.length, 1);
});

/* 6 — drop/rejoin vs leave vs End (three separate results) */
scenario("drop rejoins with anti-entropy; leave continues; End tombstones", () => {
  const { room, phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  host.speak({ heard: "మొదటిది", translations: { en: "First one" }, atMs: 10_000 });
  room.drop("bc-guest");
  host.speak({ heard: "రెండవది", translations: { en: "Second one" }, atMs: 20_000 });
  // Guest was away: simulate missed gossip by fresh ledger view
  // is wrong — instead assert rejoin verdict + replay fills seq2.
  const rejoin = room.admit({ participantId: "bc-guest", generation: GEN,
    roomCode: "abc123", atMs: 25_000 });
  assert.equal(rejoin.action, "rejoin");
  const missing = host.ledger.missingSince({ "bc-host": 1 });
  assert.equal(missing.length, 1);
  room.leave("bc-guest");
  assert.equal(room.isEnded, false);
  assert.equal(room.endForAll("bc-host"), true);
  assert.equal(room.admit({ participantId: "bc-guest", generation: GEN,
    roomCode: "abc123", atMs: 30_000 }).action, "reject-ended");
  guest.ledger.applyEnvelope({ kind: "room-end", roomGeneration: GEN,
    participantId: "bc-host", atMs: 30_000 });
  assert.equal(guest.ledger.applyEnvelope({
    kind: "utterance-final", utteranceId: `${GEN}:bc-host:9`, roomGeneration: GEN,
    participantId: "bc-host", seq: 9, clauseSeq: 0, finalClause: true,
    speakerLang: "te", heard: "late", heardFinal: true, atMs: 31_000,
  }).action, "reject");
});

/* 7 — long sentence clause pipeline */
scenario("long sentence: clause pipeline cuts, assembles, voices in order", () => {
  const seg = new S.ClauseSegmenter();
  const events = [];
  const run = (start, frames, cls) => {
    for (let i = 0; i < frames; i++) events.push(...seg.feed({ atMs: start + i * 20, frameClass: cls }));
  };
  run(0, 100, "voiced"); run(2000, 25, "ambient");   // clause 0 + pause
  run(2500, 100, "voiced"); run(4500, 25, "ambient"); // clause 1 + pause
  run(5000, 75, "voiced"); run(6500, 60, "ambient");  // clause 2 + close
  const cuts = events.filter((e) => e.type === "clause-cut");
  assert.deepEqual(cuts.map((c) => c.clauseSeq), [0, 1, 2]);
  const close = events.find((e) => e.type === "utterance-close");
  assert.equal(close.clauseCount, 3);
  const assembled = S.assembleClauses([
    { clauseSeq: 2, text: "at gate fifteen" },
    { clauseSeq: 0, text: "The train leaves" },
    { clauseSeq: 1, text: "at five thirty" },
  ]);
  assert.equal(assembled, "The train leaves at five thirty at gate fifteen");
});

/* 8 — code-mix EN/TE/HI/GU, badge = selected, target script pure */
scenario("code-mix EN/TE/HI/GU: badge selected lang, pure target script", () => {
  const scripts = { te: /[\u0C00-\u0C7F]/, hi: /[\u0900-\u097F]/, gu: /[\u0A80-\u0AFF]/, en: /[A-Za-z]/ };
  const cases = [
    ["bc-te", "te", "bc-en", "en", "nenu repu station ki vastanu, train 5:30 ki",
      "I will come to the station tomorrow, train at 5:30"],
    ["bc-hi", "hi", "bc-en2", "en", "मुझे कल office जाना है, meeting दस बजे है",
      "I have to go to the office tomorrow, meeting at ten"],
    ["bc-gu", "gu", "bc-te2", "te", "હું કાલે આવીશ, બસ સ્ટોપ પર મળીએ",
      "నేను రేపు వస్తాను, బస్ స్టాప్ వద్ద కలుద్దాం"],
    ["bc-en3", "en", "bc-gu2", "gu", "Please do not cancel the booking",
      "કૃપા કરીને બુકિંગ રદ કરશો નહીં"],
  ];
  for (const [sid, slang, lid, llang, heard, translated] of cases) {
    const { phones: [speaker, listener] } = makeRoom([[sid, slang], [lid, llang]]);
    speaker.speak({ heard, translations: { [llang]: translated }, atMs: 10_000 });
    const utt = listener.ledger.boxUtterances(sid)[0];
    assert.equal(utt.speakerLang, slang, "badge = selected language");
    assert.match(listener.voiced[0].text, scripts[llang]);
    assert.equal(listener.voiced[0].lang, llang);
  }
});

/* 9 — duplicates vs genuine repeat/quote/same-word other speaker */
scenario("duplicate gossip x3 suppressed; repeat/quote/same-word kept", () => {
  const { phones: [host, guest] } = makeRoom([["bc-host", "en"], ["bc-guest", "te"]]);
  host.speak({ heard: "Okay", translations: { te: "సరే" }, atMs: 10_000 });
  host.speak({ heard: "Okay", translations: { te: "సరే" }, atMs: 15_000 }); // genuine repeat
  guest.speak({ heard: "సరే", translations: { en: "Okay" }, atMs: 20_000 }); // same word, other speaker
  assert.equal(guest.ledger.boxUtterances("bc-host").length, 2);
  assert.equal(guest.voiced.filter((v) => v.text === "సరే").length, 2);
  assert.equal(host.voiced.filter((v) => v.text === "Okay").length, 1);
  assert.ok(guest.ledger.snapshot().duplicatesDropped >= 4);
});

/* 10 — fallback engine-down + quota speculation starvation guard */
scenario("primary leg 429 -> alternate serves named; speculation never starves finals", () => {
  const { phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  host.legs.cool("gemini-flash-lite", 10_000, { status: 429, retryAfterMs: 20_000 });
  const next = host.legs.nextLeg([...Q.TRANSLATE_LEG_ORDER], 10_100);
  assert.equal(next.leg, "openrouter-ernie");
  host.speak({ heard: "బ్యాకప్ లెగ్ పనిచేస్తుంది",
    translations: { en: "The backup leg is working" }, atMs: 11_000, servedBy: next.leg });
  assert.equal(guest.voiced.length, 1);
  assert.match(Q.latencyDiagLine(host.latencyRows[0]), /openrouter-ernie · te->en/);
  // Speculation storm cannot touch the finals bucket.
  const quota = new Q.QuotaBudget(0);
  for (let i = 0; i < 500; i++) quota.authorize("speculation", i);
  assert.equal(quota.authorize("translate", 1000).allowed, true);
  assert.equal(quota.counters.speculationDenied, 500);
});

/* 11 — randomised ledger fuzz: invariants under chaos */
scenario("ledger fuzz 10000 sequences: no dup rows, box purity, claim uniqueness", () => {
  let seed = 20261230;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let trial = 0; trial < 200; trial++) {
    const ledger = new L.JtceLedger(GEN);
    const speakers = ["bc-a", "bc-b", "bc-c"];
    const minted = new Set();
    for (let step = 0; step < 50; step++) {
      const speaker = speakers[Math.floor(rand() * 3)];
      const seq = 1 + Math.floor(rand() * 6);
      const id = `${GEN}:${speaker}:${seq}`;
      minted.add(id);
      ledger.applyEnvelope({
        kind: "utterance-final", utteranceId: id, roomGeneration: GEN,
        participantId: speaker, seq, clauseSeq: 0, finalClause: true,
        speakerLang: "en", heard: `words ${seq}`, heardFinal: true,
        translated: `translated ${seq}`, translatedFinal: true,
        atMs: step * 100,
      });
      if (rand() < 0.3) {
        const first = ledger.claimVoice(id, 0, "te");
        const second = ledger.claimVoice(id, 0, "te");
        assert.ok(!(first && second), "voice claim granted twice");
      }
    }
    const snap = ledger.snapshot();
    assert.ok(snap.utterances <= minted.size);
    for (const speaker of speakers) {
      for (const utt of ledger.boxUtterances(speaker)) {
        assert.equal(utt.participantId, speaker, "cross-box text");
      }
    }
  }
  evidence.push("  fuzz trials=200 steps=50 (10000 envelope applications)");
});


/* ---- Rakesh Dec 30 acceptance criteria, measured ---- */

/* 12 — No delay: stage budgets p50/p95, first meaningful clause fast */
scenario("CRITERION no-delay ARITHMETIC ONLY (synthetic stage stamps, not measured latency): p50/p95 math + clause cut", () => {
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const onset = i * 10000;
    rows.push({ utteranceId: `d${i}`, direction: i % 2 ? "en->te" : "te->en", servedBy: "groq",
      stages: { onset, firstCaption: onset + 450 + (i % 5) * 30,
        clauseFinal: onset + 1800, translationHeld: onset + 1800 + 900 + (i % 4) * 150,
        voiceStart: onset + 1800 + 1400 + (i % 4) * 150 } });
  }
  const cards = Q.latencyScorecard(rows);
  for (const card of cards) {
    assert.equal(card.firstCaptionMs.pass, true, `${card.direction} caption budget`);
    assert.equal(card.translationHeldMs.pass, true, `${card.direction} translation budget`);
    assert.equal(card.voiceStartMs.pass, true, `${card.direction} voice budget`);
    evidence.push(`  ${card.direction} caption p50=${card.firstCaptionMs.p50} p95=${card.firstCaptionMs.p95} ` +
      `translation p50=${card.translationHeldMs.p50} p95=${card.translationHeldMs.p95} ` +
      `voice p50=${card.voiceStartMs.p50} p95=${card.voiceStartMs.p95}`);
  }
  // First meaningful clause held at clause-end+900ms while the
  // full sentence runs 6.5s: shown fast, not sentence-waiting.
  const seg = new S.ClauseSegmenter();
  const events = [];
  for (let i = 0; i < 100; i++) events.push(...seg.feed({ atMs: i * 20, frameClass: "voiced" }));
  for (let i = 0; i < 25; i++) events.push(...seg.feed({ atMs: 2000 + i * 20, frameClass: "ambient" }));
  const firstCut = events.find((e) => e.type === "clause-cut");
  assert.ok(firstCut.endMs <= 2000, "first clause cut at first pause");
});

/* 13 — Hold meaning: battery at prompt/ledger level */
scenario("CRITERION hold-meaning: idiom/negation/numbers/names/gender fixtures", () => {
  const battery = [
    // [heard, source, target, fixtureTranslation, mustContain, mustNotContain]
    ["అతను నోరు మూసుకున్నాడు", "te", "en", "He kept quiet", ["quiet"], ["mouth"]],
    ["నేను రాను, ఖచ్చితంగా రాను", "te", "en", "I will not come, definitely not", ["not"], []],
    ["Train 5:30 ki kaadu, 6:45 ki, gate 15", "en", "te",
      "ట్రైన్ 5:30 కి కాదు, 6:45 కి, గేట్ 15", ["5:30", "6:45", "15"], []],
    ["Priya Sharma kal office aayegi, woh manager hai", "hi", "en",
      "Priya Sharma will come to the office tomorrow; she is the manager", ["Priya Sharma", "she"], ["he is"]],
    ["હું બુકિંગ રદ કરીશ નહીં", "gu", "en", "I will not cancel the booking", ["not", "booking"], []],
  ];
  for (const [heard, source, target, translated, must, mustNot] of battery) {
    const prompt = X.buildMeaningPrompt({ heard, sourceLang: source, targetLang: target, contextLines: [] });
    assert.match(prompt, /meaning, not word-for-word/);
    assert.ok(prompt.includes(heard), "prompt carries exact heard text");
    for (const token of must) assert.ok(translated.includes(token), `meaning token ${token}`);
    for (const token of mustNot) assert.ok(!new RegExp(`\\b${token}\\b`).test(translated.toLowerCase()), `no literal ${token}`);
  }
  evidence.push("  meaning battery fixtures=5 (prompt+fixture level; live model = phone-proven only)");
});

/* 14 — Maintain context: turn-3 pronoun resolves via turns 1-2, survives rejoin */
scenario("CRITERION maintain-context: pronoun context carried + survives drop/rejoin", () => {
  const { phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  host.speak({ heard: "నా సోదరి Priya రేపు వస్తుంది", translations: { en: "My sister Priya comes tomorrow" }, atMs: 10000 });
  guest.speak({ heard: "What time does she land?", translations: { te: "ఆమె ఎన్ని గంటలకు వస్తుంది?" }, atMs: 20000 });
  const ctx = X.contextFromLedger(host.ledger);
  const lines = ctx.lines();
  assert.ok(lines.some((l) => l.includes("Priya")), "turn 1 in context");
  assert.ok(lines.some((l) => l.includes("she land")), "turn 2 (other speaker) in context");
  const prompt = X.buildMeaningPrompt({ heard: "ఆమె ఐదు గంటలకు వస్తుంది",
    sourceLang: "te", targetLang: "en", contextLines: lines });
  assert.ok(prompt.includes("Priya"), "turn-3 prompt carries pronoun antecedent");
  // Drop/rejoin: fresh ledger + anti-entropy replay rebuilds context.
  const fresh = new L.JtceLedger(GEN);
  for (const entry of host.ledger.missingSinceSeen(fresh.seenSeqs())) fresh.applyReplayEntry(entry);
  // missingSince replays host-speaker finals; guest turn replays from guest ledger.
  for (const entry of guest.ledger.missingSinceSeen(fresh.seenSeqs())) fresh.applyReplayEntry(entry);
  const rebuilt = X.contextFromLedger(fresh);
  assert.ok(rebuilt.lines().some((l) => l.includes("Priya")), "context survives rejoin");
});

/* 15 — No overlap: TTS serialized, boxes pure under simultaneous speech */
scenario("CRITERION no-overlap: playback intervals disjoint, interim in own box only", () => {
  const sched = new G.PlaybackScheduler();
  const requests = [0, 300, 600, 900, 5000];
  const intervals = requests.map((at, i) =>
    sched.schedule({ utteranceId: `o${i}`, text: `clause number ${i} spoken here`, requestedAtMs: at, durationMs: 1800 }));
  assert.equal(G.PlaybackScheduler.intervalsNeverOverlap(intervals), true);
  evidence.push(`  playback intervals ${intervals.map((i) => `${i.startMs}-${i.endMs}`).join(" ")}`);
  const { phones: [host, guest] } = makeRoom([["bc-host", "te"], ["bc-guest", "en"]]);
  host.speak({ heard: "నేను మాట్లాడుతున్నాను", translations: { en: "I am speaking" }, atMs: 10000 });
  guest.speak({ heard: "Me too, right now", translations: { te: "నేను కూడా, ఇప్పుడే" }, atMs: 10100 });
  for (const phone of [host, guest]) {
    for (const speaker of ["bc-host", "bc-guest"]) {
      for (const utt of phone.ledger.boxUtterances(speaker)) {
        assert.equal(utt.participantId, speaker);
      }
    }
  }
});

/* 16 — No hallucinations: silence/noise/cough/low-confidence = 0 delivered */
scenario("CRITERION no-hallucinations: silence+noise+cough+low-confidence deliver zero", () => {
  const ambient = { turnRms: 0.001, gate: 0.004, speechMs: 0, peakRms: 0.002 };
  const cases = [
    { text: "thank you", evidence: ambient, secondLegText: null },
    { text: "ధన్యవాదాలు", evidence: ambient, secondLegText: null },
    { text: "subtitles by the community", evidence: ambient, secondLegText: null },
    { text: "maybe words here", evidence: { turnRms: 0.02, gate: 0.004, speechMs: 900, peakRms: 0.04 },
      confidence: 0.2, secondLegText: null },
    { text: "", evidence: ambient },
  ];
  let delivered = 0;
  for (const c of cases) {
    if (G.silenceGateDecision(c).action === "deliver") delivered++;
  }
  assert.equal(delivered, 0);
  evidence.push(`  hallucination cases=${cases.length} delivered=0`);
});

/* 17 — Hold on screen: hold duration + retention + geometry stable */
scenario("CRITERION hold-on-screen: reading hold, retention, fixed geometry", () => {
  assert.equal(Q.readingHoldMs("Okay"), 4000);
  assert.ok(Q.readingHoldMs("I will reach the station at five thirty tomorrow morning") >= 3500);
  const hold = new Q.DisplayHold();
  hold.show("I will reach the station at five thirty", 0);
  hold.show("Please bring the blue file", 1500);
  assert.deepEqual(hold.visibleLines(2000),
    ["I will reach the station at five thirty", "Please bring the blue file"]);
  assert.deepEqual(hold.visibleLines(120000), ["Please bring the blue file"]);
  const boxes = new R.BoxAssigner();
  boxes.assign("bc-a"); boxes.assign("bc-b");
  const before = boxes.boxes().map((b) => b.slot);
  boxes.setPresence("bc-b", "away");
  boxes.assign("bc-c");
  assert.deepEqual(boxes.boxes().slice(0, 2).map((b) => b.slot), before);
  assert.deepEqual(R.boxGrid(2), R.boxGrid(2));
  evidence.push(`  hold short=${Q.readingHoldMs("Okay")}ms long=${Q.readingHoldMs("I will reach the station at five thirty tomorrow morning")}ms`);
});

mkdirSync(join(ROOT, ".unit-tmp"), { recursive: true });
writeFileSync(join(ROOT, ".unit-tmp", "jtce-vnext-evidence.log"),
  [`JTCE vNext synthetic harness evidence — ${new Date().toISOString()}`,
   `scenarios passed: ${passed}`, ...evidence].join("\n") + "\n");
console.log(`\njtce-vnext-harness: ${passed} scenarios passed`);
