#!/usr/bin/env python3
"""JusTalk V5 Phase 3 (Worker B) — bench manifest expansion.

Adds, WITHOUT touching existing rows:
  * 26 te<->en translation rows (13 te->en + 13 en->te), mirroring
    the 13 hi<->en turn types (plain, idiom, sarcasm, fragment,
    codeswitch, numbers, polite, blunt, negation, question, long,
    names, interrupt). Text-only rows: no Kokoro te/gu voice exists,
    so voice/file/duration are null; the translate arms need text only.
  * 7 new STT rows: 4 conversational (hi/en, Kokoro audio generated
    by generate_phase3_audio.py) + 1 hi+en codeswitch (Kokoro audio)
    + 2 conversational te/gu with audioStatus "pending" (no Kokoro
    te/gu voice; audio via the browser speechSynthesis capture
    procedure in the rerun runbook — NOT yet executed, 0 provider
    calls, recorded as explicit skipped rows by the bench page).
  * 1 te+en codeswitch STT row (cs-te-en-01) with audioStatus
    "pending" for the same reason.
  * `lid` section: 8 human-labelled code-switch utterances with
    expected spans / switch word-indices / entities, for client-side
    LID scoring (0 provider calls).
  * `translation_rubric`: the hand-scoring rubric (same as hi<->en).

Idempotent: skips ids already present. Writes the manifest in
v4-trials/audio AND mirrors it to public/v4-audio (the copy the
bench page serves). Duration_s for Kokoro items is filled in by
generate_phase3_audio.py after rendering.
"""
import json
from pathlib import Path

ROOT = Path.home() / "workspace" / "bhashacall"
MANIFESTS = [ROOT / "v4-trials" / "audio" / "manifest.json",
             ROOT / "public" / "v4-audio" / "manifest.json"]

TE_EN = [
    ("tr-te-en-01-plain", "te", "en", "నేను రేపు ఉదయం పది గంటలకు వస్తాను.",
     "I will come tomorrow at ten in the morning."),
    ("tr-te-en-02-idiom", "te", "en", "ఈ పని నా తలకు మించింది.",
     "This work is beyond me."),
    ("tr-te-en-03-sarcasm", "te", "en", "వాహ్, మరో మీటింగ్. చాలా బాగుంది.",
     "Oh great, another meeting. Wonderful."),
    ("tr-te-en-04-fragment", "te", "en", "ఆ తర్వాత, నీకు తెలుసా?",
     "And then — you know?"),
    ("tr-te-en-05-codeswitch", "te", "en", "రేపు మీటింగ్ ఉంది, ప్లీజ్ స్లైడ్స్ పంపించు.",
     "There is a meeting tomorrow, please send the slides."),
    ("tr-te-en-06-numbers", "te", "en",
     "మంగళవారం తొమ్మిదో తేదీన నాలుగు వేల ఐదు వందల రూపాయలు.",
     "Four thousand five hundred rupees on Tuesday the 9th."),
    ("tr-te-en-07a-polite", "te", "en", "దయచేసి తలుపు మూస్తారా?",
     "Could you please close the door?"),
    ("tr-te-en-07b-blunt", "te", "en", "తలుపు మూసెయ్.", "Close the door."),
    ("tr-te-en-08-negation", "te", "en", "ఇప్పుడు పంపొద్దు.", "Don't send it yet."),
    ("tr-te-en-09-question", "te", "en", "నీకు ఏమనిపిస్తోంది, అతను వస్తాడా?",
     "What do you think — will he actually come?"),
    ("tr-te-en-10-long", "te", "en",
     "నేను అతనికి ఫైల్ పంపించాను. అతను ఈ రోజు దాన్ని చూస్తానని చెప్పాడు. "
     "ఏదైనా అర్థం కాకపోతే నాకు ఫోన్ చేస్తాడు.",
     "I had sent him the file. He said he would look at it today. "
     "If anything is unclear, he will call me."),
    ("tr-te-en-11-names", "te", "en", "రాహుల్ రేపు ఢిల్లీ నుండి ముంబై వెళ్తున్నాడు.",
     "Rahul is going from Delhi to Mumbai tomorrow."),
    ("tr-te-en-12-interrupt", "te", "en", "ఆగు, ఆగు, నేను ఇప్పుడే చెప్తున్నాను.",
     "Wait, wait — I am telling you right now."),
]
EN_TE = [
    ("tr-en-te-01-plain", "en", "te", "I will come tomorrow at ten in the morning.",
     "నేను రేపు ఉదయం పది గంటలకు వస్తాను."),
    ("tr-en-te-02-idiom", "en", "te", "It's raining cats and dogs.",
     "కుండపోతగా వర్షం పడుతోంది."),
    ("tr-en-te-03-sarcasm", "en", "te", "Oh great, another meeting.",
     "వాహ్, మరో మీటింగ్."),
    ("tr-en-te-04-fragment", "en", "te", "And then, you know?",
     "ఆ తర్వాత, నీకు తెలుసా?"),
    ("tr-en-te-05-codeswitch", "en", "te", "Repu meeting undi, please slides pampinchu.",
     "రేపు మీటింగ్ ఉంది, ప్లీజ్ స్లైడ్స్ పంపించు."),
    ("tr-en-te-06-numbers", "en", "te",
     "Four thousand five hundred rupees on Tuesday the 9th.",
     "మంగళవారం తొమ్మిదో తేదీన నాలుగు వేల ఐదు వందల రూపాయలు."),
    ("tr-en-te-07a-polite", "en", "te", "Could you please close the door?",
     "దయచేసి తలుపు మూస్తారా?"),
    ("tr-en-te-07b-blunt", "en", "te", "Close the door.", "తలుపు మూసెయ్."),
    ("tr-en-te-08-negation", "en", "te", "Don't send it yet.", "ఇప్పుడు పంపొద్దు."),
    ("tr-en-te-09-question", "en", "te", "Do you think he will actually come?",
     "నీకు ఏమనిపిస్తోంది, అతను వస్తాడా?"),
    ("tr-en-te-10-long", "en", "te",
     "I sent him the file. He said he would look at it today. "
     "If anything is unclear, he will call me.",
     "నేను అతనికి ఫైల్ పంపించాను. అతను ఈ రోజు దాన్ని చూస్తానని చెప్పాడు. "
     "ఏదైనా అర్థం కాకపోతే నాకు ఫోన్ చేస్తాడు."),
    ("tr-en-te-11-names", "en", "te", "Rahul is going from Delhi to Mumbai tomorrow.",
     "రాహుల్ రేపు ఢిల్లీ నుండి ముంబై వెళ్తున్నాడు."),
    ("tr-en-te-12-interrupt", "en", "te", "Wait, wait, I am telling you right now.",
     "ఆగు, ఆగు, నేను ఇప్పుడే చెప్తున్నాను."),
]

# STT rows: (id, lang, voice, kokoro_lang, speed, text, source, audioStatus)
# audioStatus "ready" = file will exist after generate_phase3_audio.py;
# "pending" = no audio yet (no Kokoro voice for te/gu), bench page
# records one explicit skipped row per pending item, 0 provider calls.
STT_NEW = [
    ("conv-hi-01", "hi", "hm_omega", "hi", 1.0,
     "कल की मीटिंग में क्या हुआ? मैं देर से आया था।",
     "synthetic-conversational", "ready"),
    ("conv-hi-02", "hi", "hm_psi", "hi", 1.0,
     "मैं मतलब, कल नहीं, परसों आता हूँ, ठीक है?",
     "synthetic-conversational", "ready"),
    ("conv-en-01", "en", "af_heart", "en-us", 1.0,
     "So what happened at yesterday's meeting? I was late — did I miss anything important?",
     "synthetic-conversational", "ready"),
    ("conv-en-02", "en", "am_adam", "en-us", 1.0,
     "I mean, not tomorrow — the day after. Is that okay with you?",
     "synthetic-conversational", "ready"),
    ("conv-te-01", "te", None, None, 1.0,
     "నిన్న మీటింగ్‌లో ఏం జరిగింది? నేను ఆలస్యంగా వచ్చాను.",
     "synthetic-conversational", "pending"),
    ("conv-gu-01", "gu", None, None, 1.0,
     "ગઈકાલની મીટિંગમાં શું થયું? હું મોડો આવ્યો હતો.",
     "synthetic-conversational", "pending"),
    ("cs-hi-en-01", "hi", "hm_omega", "hi", 1.0,
     "कल मीटिंग है, but I won't be able to attend.",
     "synthetic-codeswitch", "ready"),
    ("cs-te-en-01", "te", None, None, 1.0,
     "రేపు వస్తాను, but I might be a little late.",
     "synthetic-codeswitch", "pending"),
]

RUBRIC = (
    "Hand-scored meaning 0-2 per turn, same rubric as hi<->en (audit section 4.2): "
    "2 = full meaning carried with natural target phrasing, entities/numbers preserved; "
    "1 = meaning mostly carried with a material gap (dropped clause, wrong entity/number, "
    "wrong polarity or register); 0 = meaning lost or wrong. Bar: mean >=1.7 per direction. "
    "Scores are hand-scored from the transcripts in the report — the scorer does arithmetic, "
    "not judgement; scores are NOT stored in the bench JSONs."
)

PHASE3_NOTES = (
    "Phase 3 (Dec 8, 2026, Worker B): te<->en translation rows are text-only (no Kokoro te/gu "
    "voice exists). Conversational STT rows are synthetic/consented utterances written for the "
    "bench (no real personal conversations); hi/en audio is Kokoro TTS (local, free), same "
    "method as Dec 8; te/gu conversational + te+en codeswitch audio is PENDING — no local "
    "te/gu TTS voice; capture via the in-browser speechSynthesis procedure in "
    "v4-trials/RERUN-RUNBOOK-V5-PHASE3.md appendix (not yet executed). Pending-audio items "
    "are recorded as explicit skipped rows (0 provider calls), never as passes."
)


def main() -> None:
    manifest = json.loads(MANIFESTS[0].read_text(encoding="utf-8"))
    have_tr = {e["id"] for e in manifest.get("translation", [])}
    added_tr = 0
    for item_id, frm, to, text, ref in TE_EN + EN_TE:
        if item_id in have_tr:
            continue
        manifest["translation"].append({
            "id": item_id, "lang": frm, "voice": None, "kokoro_lang": None,
            "speed": 1, "text": text, "reference": ref, "duration_s": None,
            "file": None, "from": frm, "to": to,
            "source": "synthetic-translation-te-en",
        })
        added_tr += 1
    have_stt = {e["id"] for e in manifest.get("stt", [])}
    added_stt = 0
    for item_id, lang, voice, klang, speed, text, source, status in STT_NEW:
        if item_id in have_stt:
            continue
        entry = {
            "id": item_id, "lang": lang, "voice": voice, "kokoro_lang": klang,
            "speed": speed, "text": text, "reference": text,
            "duration_s": None,
            "file": f"{item_id}.wav" if status == "ready" else None,
            "source": source, "audioStatus": status,
        }
        if status == "pending":
            entry["audioGeneration"] = (
                "pending — no local te/gu TTS voice; capture via browser "
                "speechSynthesis procedure (rerun runbook appendix), not yet executed")
        manifest["stt"].append(entry)
        added_stt += 1
    # LID section (added once; cs-hi-en-01 text is finalised by the
    # audio generator if Kokoro cannot render the mixed-script text).
    if "lid" not in manifest:
        manifest["lid"] = [
            {"id": "lid-hi-en-01", "text": "कल मीटिंग है, but I won't be able to attend.",
             "expectedDominant": "hi",
             "expectedSpans": [{"text": "कल मीटिंग है,", "lang": "hi"},
                               {"text": "but I won't be able to attend.", "lang": "en"}],
             "switchWordIndices": [3], "entities": [],
             "linkedStt": "cs-hi-en-01", "linkedTranslation": None,
             "note": "Borrowed word 'मीटिंग' inside the hi span must NOT flip the language."},
            {"id": "lid-hi-en-02",
             "text": "मुझे इस काम में हाथ बँटाना होगा, and please send the slides by tomorrow",
             "expectedDominant": "hi",
             "expectedSpans": [{"text": "मुझे इस काम में हाथ बँटाना होगा,", "lang": "hi"},
                               {"text": "and please send the slides by tomorrow", "lang": "en"}],
             "switchWordIndices": [7], "entities": [],
             "linkedStt": None, "linkedTranslation": None, "note": ""},
            {"id": "lid-hi-en-03", "text": "कल मीटिंग है, प्लीज़ स्लाइड्स भेज दो",
             "expectedDominant": "hi",
             "expectedSpans": [{"text": "कल मीटिंग है, प्लीज़ स्लाइड्स भेज दो", "lang": "hi"}],
             "switchWordIndices": [], "entities": [],
             "linkedStt": None, "linkedTranslation": "tr-hi-en-05-codeswitch",
             "note": "NO-SWITCH trap: borrowed 'मीटिंग'/'स्लाइड्स' must not flip the language."},
            {"id": "lid-te-en-01", "text": "రేపు వస్తాను, but I might be a little late.",
             "expectedDominant": "te",
             "expectedSpans": [{"text": "రేపు వస్తాను,", "lang": "te"},
                               {"text": "but I might be a little late.", "lang": "en"}],
             "switchWordIndices": [2], "entities": [],
             "linkedStt": "cs-te-en-01", "linkedTranslation": None,
             "note": "Architecture section 3.4 worked example."},
            {"id": "lid-te-en-02", "text": "నేను ఫైల్ పంపించాను, please check it and let me know",
             "expectedDominant": "te",
             "expectedSpans": [{"text": "నేను ఫైల్ పంపించాను,", "lang": "te"},
                               {"text": "please check it and let me know", "lang": "en"}],
             "switchWordIndices": [3], "entities": [],
             "linkedStt": None, "linkedTranslation": None, "note": ""},
            {"id": "lid-te-en-03", "text": "రేపు మీటింగ్ ఉంది, ప్లీజ్ స్లైడ్స్ పంపించు",
             "expectedDominant": "te",
             "expectedSpans": [{"text": "రేపు మీటింగ్ ఉంది, ప్లీజ్ స్లైడ్స్ పంపించు", "lang": "te"}],
             "switchWordIndices": [], "entities": [],
             "linkedStt": None, "linkedTranslation": "tr-te-en-05-codeswitch",
             "note": "NO-SWITCH trap: borrowed 'మీటింగ్'/'స్లైడ్స్' must not flip the language."},
            {"id": "lid-gu-en-01", "text": "કાલે મીટિંગ છે, please slides મોકલી દો",
             "expectedDominant": "gu",
             "expectedSpans": [{"text": "કાલે મીટિંગ છે,", "lang": "gu"},
                               {"text": "please slides", "lang": "en"},
                               {"text": "મોકલી દો", "lang": "gu"}],
             "switchWordIndices": [3, 5], "entities": [],
             "linkedStt": None, "linkedTranslation": None,
             "note": "Two switches in one turn."},
            {"id": "lid-te-en-04",
             "text": "రాహుల్ రేపు ఢిల్లీ నుండి ముంబై వెళ్తున్నాడు, his flight is at 3 pm",
             "expectedDominant": "te",
             "expectedSpans": [{"text": "రాహుల్ రేపు ఢిల్లీ నుండి ముంబై వెళ్తున్నాడు,", "lang": "te"},
                               {"text": "his flight is at 3 pm", "lang": "en"}],
             "switchWordIndices": [6],
             "entities": [{"text": "రాహుల్", "forms": ["రాహుల్", "Rahul"]},
                          {"text": "ఢిల్లీ", "forms": ["ఢిల్లీ", "Delhi"]},
                          {"text": "ముంబై", "forms": ["ముంబై", "Mumbai"]},
                          {"text": "3 pm", "forms": ["3 pm", "3pm", "3 p.m."]}],
             "linkedStt": None, "linkedTranslation": "tr-te-en-11-names",
             "note": "Entities + time must be preserved verbatim (or established transliteration)."},
        ]
    manifest["translation_rubric"] = RUBRIC
    manifest["phase3_notes"] = PHASE3_NOTES
    for path in MANIFESTS:
        path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"added translation rows: {added_tr} (total {len(manifest['translation'])})")
    print(f"added stt rows: {added_stt} (total {len(manifest['stt'])})")
    print(f"lid rows: {len(manifest.get('lid', []))}")


if __name__ == "__main__":
    main()
