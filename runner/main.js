import {
  en_layouts, zh_layouts, zh_groups, zh_vowels, zh_vowel_by_code, zh_vowel_fallback, zh_tones,
  zh_quote_cycles, ZH_NO_INITIAL, ZH_WILD, zh_wild, EN_NO_CAPITAL_AFTER, EN_TITLES, SYM, DEFAULT_PHRASES,
} from "./maps.js?v=8";
import { en_rank, zh_rank, zh_span, zh_commit } from "./ranker.js?v=8";
import { clear_filter_cache, zh_has_prefix } from "./read_data.js?v=8";

const SLOTS = 5; // candidate buttons "00".."04"
const ALL_SLOTS = 15; // expanded list: candidates on all 3 rows

const st = {
  lang: "en", // "en" | "zh"
  mode: "main", // "main" | "fn" | "common" | "tools" | "punc" | "number" | "ts" | "ts_consonant" | "ts_vowel"
  text: "", // committed text before the cursor
  after: "", // committed text after the cursor
  en_buf: "", // English: key digits of the word being typed
  zh_done: [], // Chinese: finished syllables of the word being typed
  zh_cur: {}, // Chinese: syllable being typed {group, initial, ini_label, vowel, coda, tone, wild}
  cands: [],
  page: 0,
  expanded: false, // "…" opened: candidates cover the keys
  xpage: 0, // page of the expanded list
  sel: 0, // highlighted candidate (arrow keys move it; Space takes it)
  sel_moved: false, // the arrows moved the highlight since the list changed
  just_done: false, // a word was just finished: the arrows browse the next-word suggestions
  caps: 0, // 0 lower, 1 Title (next word only), 2 SCREAMING (stays)
  tap: null, // multi-tap character not yet confirmed {id, base, variants, i}
  all_selected: false, // whether the entire buffer text is currently selected
  phrase_page: 0, // current page index in "common" mode
  phrase_op: "none", // "none" | "del" | "edit"
  phrase_query: "", // search keyword in "common" mode
  phrase_query_from_box: false, // whether phrase_query was taken from the main input box
  tools_page: 0, // current page index in "tools" mode
};
try {
  const saved_lang = localStorage.getItem("ime_lang");
  if (saved_lang === "en" || saved_lang === "zh") st.lang = saved_lang;
} catch {}

const $ = (id) => document.getElementById(id);
const K = (label, act, val, off = false) => ({ label, act, val, off });
const chars = (s) => [...s];

// ------------------------------------------------------------ text helpers

function delete_last_char() {
  st.text = chars(st.text).slice(0, -1).join("");
  clear_filter_cache();
}

// Backspace with nothing being typed: an English word before the cursor
// (with the space after it) goes as a whole; anything else, like a Chinese
// character or punctuation, goes one character at a time. This depends on
// the text, not the current language, so mixed text works either way.
const EN_WORD_END = /[A-Za-z][A-Za-z'\-]*\.? ?$/;
function delete_back() {
  const m = st.text.match(EN_WORD_END);
  if (m && (m.index === 0 || !/[A-Za-z0-9]/.test(st.text[m.index - 1]))) {
    st.text = st.text.slice(0, m.index);
    clear_filter_cache();
  } else delete_last_char();
}

function last_token() {
  const m = st.text.match(/(\S+)\s*$/);
  return m ? m[1] : "";
}

// Start of text, after a newline, or after . ! ? … (except "Mr." and the like).
function at_sentence_start() {
  const t = st.text.replace(/[ \t]+$/, "");
  if (t === "" || t.endsWith("\n")) return true;
  const last = last_token();
  if (/[!?…。！？]$/.test(last)) return true;
  return last.endsWith(".") && !EN_TITLES.has(last.slice(0, -1).toLowerCase());
}

// Capitalize the next English word? Sentence start, and after Mr./Mrs./Ms./Dr.
function en_title_next() {
  if (at_sentence_start()) return true;
  const last = last_token();
  return last.endsWith(".") && !EN_NO_CAPITAL_AFTER.has(last.slice(0, -1).toLowerCase());
}

function en_case(word) {
  if (st.caps === 2) return word.toUpperCase();
  if (st.caps === 1 || en_title_next()) return word.charAt(0).toUpperCase() + word.slice(1);
  return word;
}

// Previous word for en_rank: "<s>" at a sentence start, else the last word
// without punctuation around it ("Mr." keeps its period).
function en_prev() {
  if (at_sentence_start()) return "<s>";
  const last = last_token();
  if (last.endsWith(".") && EN_TITLES.has(last.slice(0, -1).toLowerCase())) return last;
  return last.replace(/^[^A-Za-z']+/, "").replace(/[^A-Za-z'\-]+$/, "");
}

// Last words before the cursor for en_rank's longer contexts, oldest first,
// as get_sequences.py counted them: "<s>" first when a sentence or clause
// (after , ; : or anything but letters) starts within them. "Mr." -> "Mr".
const EN_TITLE_DOT = new RegExp("\\b(" + [...EN_TITLES].join("|") + ")\\.", "gi");
function en_history(n = 3) {
  if (at_sentence_start()) return ["<s>"];
  const t = st.text.slice(-300).replace(EN_TITLE_DOT, "$1");
  const words = t.match(/[A-Za-z'\- ]*$/)[0].split(" ").map((w) => w.replace(/^['-]+|-+$/g, "")).filter((w) => w);
  return ["<s>", ...words].slice(-n);
}

// ------------------------------------------------------------ Chinese syllables

function zh_stage(c) {
  if (!c.group && !c.initial) return "consonant";
  if (!c.initial) return "member";
  if (!c.vowel) return "vowel";
  if (!c.coda && zh_vowel_by_code[c.vowel].codas) return "coda";
  return "tone"; // after a coda, or after Ø/ㄦ (ㄭ)
}

// Alternative codes of one (possibly unfinished) syllable.
function zh_syllable_codes(c) {
  const head = c.initial ?? c.group ?? "";
  if (c.wild) return [head + ZH_WILD]; // ? key: any final, any tone
  if (!c.vowel) return [head];
  let rests = [c.vowel];
  if (c.coda) {
    rests = [zh_vowel_fallback[c.vowel][c.coda]];
    if (c.initial === ZH_NO_INITIAL && c.vowel === "2" && c.coda === "1") rests = ["61", "21"]; // ㄧ or ㄧㄞ (崖)
  }
  return rests.map((r) => head + r + (c.tone ?? ""));
}

function zh_composing() {
  return st.zh_done.length > 0 || Object.keys(st.zh_cur).length > 0;
}

// Every code the typed syllables can stand for.
function zh_seqs() {
  let seqs = [""];
  for (const c of [...st.zh_done, st.zh_cur]) {
    const alts = zh_syllable_codes(c);
    seqs = seqs.flatMap((s) => alts.map((a) => s + a));
  }
  return seqs.filter((s) => s);
}

// Zhuyin of each final code ("61" -> ㄧ, "34" -> ㄨㄤ), from the vowel table.
const ZH_FINAL = {};
for (const v of zh_vowels.flat()) {
  if (v === zh_wild) continue;
  ZH_FINAL[v.code] = v.label;
  v.codas?.forEach((label, i) => {
    const code = zh_vowel_fallback[v.code][i + 1];
    // the key's own cell, not a fallback (every cell of the ㄩ key is a real final)
    if (code === v.code + (i + 1) || v.code === "4") ZH_FINAL[code] = label;
  });
}
ZH_FINAL["21"] = "ㄧㄞ";
const LABIAL = new Set(["11", "12", "13", "14"]); // ㄅㄆㄇㄈ take ㄛ; others take ㄜ
const SIBILANT = new Set(["41", "42", "43", "51", "52", "53", "54"]); // ㄓㄔㄕㄖㄗㄘㄙ (+ㄭ)
const FINAL_CODE = Object.fromEntries(Object.entries(ZH_FINAL).map(([code, label]) => [label, code]));

// Does the dictionary have a syllable with this initial and final (any tone,
// or the given one)? Finals vary in length, so the tone letter ends the match.
function zh_syllable_exists(initial, final, tone) {
  return [...(tone ?? "abcde")].some((t) => zh_has_prefix(initial + final + t));
}

// How a final reads after a given initial: ㄛ/ㄜ/ㄝ and Ø/ㄦ narrow to one.
function final_label(code, initial) {
  if (code === "5") return LABIAL.has(initial) ? "ㄛ" : initial === ZH_NO_INITIAL ? "ㄛ/ㄜ/ㄝ" : "ㄜ";
  if (code === "9") return SIBILANT.has(initial) ? "Ø" : initial === ZH_NO_INITIAL ? "ㄦ" : "Ø/ㄦ";
  return ZH_FINAL[code] ?? "?";
}

// What the typed keys spell, showing only readings that exist. The keys
// ㄐㄗ, ㄛ/ㄜ/ㄝ, Ø/ㄦ and ㄧ/ㄧㄞ stand for more than one sound; the rest of the
// syllable (or the data) picks one, e.g. ㄐㄗ + ㄧ + ˋ shows ㄐㄧˋ.
function zh_syllable_label(c) {
  if (!c.initial) return c.group ? zh_groups[c.group - 1].label + "…" : ""; // group picked, consonant not yet
  const tone = c.tone ? zh_tones.find(([, t]) => t === c.tone)[0] : "";
  let ini = c.ini_label === "Ø" ? "" : c.ini_label;
  if (c.wild) return (ini || "Ø") + "?"; // consonant only, typed with the ? key
  if (!c.vowel) return ini;
  let finals = zh_syllable_codes(c).map((code) => code.slice(c.initial.length, code.length - (c.tone ? 1 : 0)));
  if (finals.length > 1) { // keep the spellings the dictionary has
    const real = finals.filter((f) => zh_syllable_exists(c.initial, f, c.tone));
    if (real.length) finals = real;
  }
  let fin = finals.map((f) => (final_label(f, c.initial) === "Ø" ? "" : final_label(f, c.initial))).join("/"); // ㄓ, not ㄓㄭ
  if (ini.length === 2) ini = /^[ㄧㄩ]/.test(fin) ? ini[0] : ini[1]; // ㄐㄑㄒ before ㄧ ㄩ, else ㄗㄘㄙ
  return ini + fin + tone;
}

function zh_back() {
  const c = st.zh_cur;
  if (c.coda) delete c.coda;
  else if (c.vowel) delete c.vowel;
  else if (c.initial) { delete c.initial; delete c.ini_label; }
  else if (c.group) delete c.group;
  else if (st.zh_done.length) {
    st.zh_cur = st.zh_done.pop();
    delete st.zh_cur.tone;
    delete st.zh_cur.wild; // back to the vowel keys, ? included
  }
}

// ------------------------------------------------------------ layouts

// Chinese keys also list, small on a second line, the other sounds they lead
// to: ㄅ over ㄆ·ㄇ·ㄈ for a consonant group, ㄛ/ㄜ/ㄝ over ㄟ·ㄡ·ㄣ·ㄥ for a vowel.
const ZH_GROUP_SUB = Object.fromEntries(zh_groups.map((g) => {
  const ms = g.members.map(([m]) => m).filter((m) => m !== "Ø");
  const all = [...ms.map((m) => m[0]), ...ms.map((m) => m.slice(1))].join(""); // ㄐㄑㄒ then ㄗㄘㄙ
  return [g.code, [...new Set(all)].filter((ch) => !g.label.includes(ch)).join("·")];
}));

// Labels after a consonant is picked only show what exists with it: the vowel
// key's own sound narrows (ㄅ: ㄛ, ㄓ: Ø), and the list and coda keys drop
// finals the dictionary never has with that consonant (ㄧㄞ outside 崖).
const real_final = (part, initial) => !FINAL_CODE[part] || zh_syllable_exists(initial, FINAL_CODE[part]);

// The finals a vowel key leads to, in full: ㄨㄛ -> ㄨㄟ·ㄨ·ㄨㄣ·ㄨㄥ.
function vowel_sub(v, initial) {
  if (!v.codas) return "";
  const out = [];
  for (const part of v.codas.flatMap((c) => c.split("/")))
    if (part !== v.label && !out.includes(part) && real_final(part, initial)) out.push(part);
  return out.join("·");
}
// A vowel key that leads to nothing with this consonant is greyed out (ㄅ + ㄩ).
const vowel_key = (initial) => (v) => {
  if (v === zh_wild) return K(v.label, "zh_wild", null);
  const sub = vowel_sub(v, initial);
  const off = !sub && !zh_syllable_exists(initial, v.code);
  return { ...K(final_label(v.code, initial), "zh_vowel", v.code, off), sub };
};

// A coda key such as ㄧ/ㄧㄞ keeps only the readings that exist.
function coda_label(label, initial) {
  const parts = label.split("/");
  if (parts.length < 2) return label;
  const real = parts.filter((p) => real_final(p, initial));
  return (real.length ? real : parts).join("/");
}

function main_layout() {
  if (st.lang === "en") {
    const l = en_layouts.main.map((row) => [...row]);
    if (st.en_buf) l[0][0] = K("'-", "key", "-"); // inside a word, Fn types ' or -
    return l;
  }
  const c = st.zh_cur, stage = zh_stage(c), BS = K(SYM.bs, "bs");
  const groups = zh_groups.map((g) => ({ ...K(g.label, "zh_group", g.code), sub: ZH_GROUP_SUB[g.code] }));
  const tones = zh_tones.map(([label, t]) => K(label, "zh_tone", t));
  switch (stage) {
    case "consonant":
      return [[K(SYM.fn, "fn"), K(SYM.space, "space"), K(SYM.punc, "punc"), K("Ø", "zh_initial", [ZH_NO_INITIAL, "Ø"]), BS], groups];
    case "member": {
      const g = zh_groups[c.group - 1];
      groups[c.group - 1] = { ...groups[c.group - 1], on: true };
      return [[...g.members.map(([label, code]) => K(label, "zh_initial", [code, label])), BS], groups];
    }
    case "vowel":
      return [
        [...zh_vowels[0].map(vowel_key(c.initial)), BS],
        zh_vowels[1].map(vowel_key(c.initial)),
      ];
    default: { // coda or tone
      const v = zh_vowel_by_code[c.vowel];
      const codas = [0, 1, 2, 3].map((i) =>
        v.codas ? K(coda_label(v.codas[i], c.initial), "zh_coda", String(i + 1), stage === "tone") : K("", "none", null, true));
      return [[...codas, BS], tones];
    }
  }
}

// English letter labels show the Caps state: abcd, Abcd (next word), ABCD (locked).
function caps_label(label) {
  if (st.caps === 2) return label.toUpperCase();
  if (st.caps === 1) return label.charAt(0).toUpperCase() + label.slice(1).toLowerCase();
  return label.toLowerCase();
}

function with_caps(lay) {
  if (st.lang !== "en") return lay;
  return lay.map((row) => row.map((key) => {
    if (key.act === "key" && key.val !== "-" || key.act === "letter" || key.act === "mode" && key.val === "ts")
      return { ...key, label: caps_label(key.label) };
    if (key.act === "caps") return { ...key, label: st.caps === 2 ? SYM.caps_lock : SYM.caps, on: st.caps > 0 };
    return key;
  }));
}

function clear_selection_text() {
  if (!st.all_selected) return false;
  st.text = "";
  st.after = "";
  st.all_selected = false;
  st.tap = null;
  clear_filter_cache();
  return true;
}

function layout() {
  if (st.mode === "main") return with_caps(main_layout());
  if (st.mode === "common") return common_layout();
  if (st.mode === "tools") return tools_layout();
  return with_caps((st.lang === "en" ? en_layouts : zh_layouts)[st.mode]);
}

function active_bar() {
  if (st.mode === "fn") return fn_bar();
  if (st.mode === "common") return common_bar();
  if (st.mode === "tools") return tools_bar();
  return null;
}

// ------------------------------------------------------------ candidates

function refresh_cands() {
  st.page = 0;
  st.expanded = false;
  st.sel = 0;
  st.sel_moved = false;
  if (st.mode !== "main") return (st.cands = []);
  if (st.lang === "en") st.cands = en_rank(en_prev(), st.en_buf, en_history());
  else st.cands = zh_rank(st.text, zh_composing() ? zh_seqs() : "");
}

function shown(word) {
  return st.lang === "en" ? en_case(word) : word;
}

function per_page() {
  return st.cands.length > SLOTS ? SLOTS - 1 : SLOTS;
}

function commit(word) {
  st.just_done = true;
  if (st.lang === "en") {
    st.text += en_case(word) + (st.after.startsWith(" ") ? "" : " ");
    if (st.caps === 1) st.caps = 0; // Title is one-shot
    st.en_buf = "";
  } else {
    // A word may cover only the first syllables typed (the others stay to
    // be converted next), or all of them (a whole converted phrase).
    const typed = [...st.zh_done, st.zh_cur].filter((c) => Object.keys(c).length);
    zh_commit(word, st.text); // learn from the pick
    st.text += word;
    const rest = typed.slice(zh_span(word, typed.length));
    st.zh_cur = rest.length && rest.at(-1) === st.zh_cur ? rest.pop() : {};
    st.zh_done = rest;
    if (zh_composing()) st.just_done = false; // still typing: the arrows browse these candidates
  }
  clear_filter_cache();
}

// Commit the top candidate if a word is being typed (before fn / punctuation).
function commit_pending() {
  const typing = st.lang === "en" ? st.en_buf : zh_composing();
  if (typing && st.cands.length) commit(st.cands[st.sel] ?? st.cands[0]);
  // Chinese: a pick that covered only the first syllables leaves the rest; convert them too.
  for (let i = 0; st.lang === "zh" && zh_composing() && i < 50; i++) {
    const c = zh_rank(st.text, zh_seqs());
    if (!c.length) break;
    commit(c[0]);
  }
  st.en_buf = "";
  st.zh_done = [];
  st.zh_cur = {};
}

function on_candidate(col) {
  const bar = active_bar();
  if (bar) { // the bar holds settings, common actions, or tools
    bar[col][2]?.();
    return;
  }
  if (st.cands.length > SLOTS && col === SLOTS - 1) { // "…": open the full list over the keys
    st.expanded = true;
    st.xpage = 0;
    return;
  }
  const i = st.page * per_page() + col;
  if (i < st.cands.length) {
    clear_selection_text();
    commit(st.cands[i]);
    refresh_cands();
  }
}

// Expanded list: candidates in the left 4 columns (12 per page); the right
// column is ✕ close, ▲ previous page, ▼ next page. Returns [label, action]
// for each of the 15 slots, row by row; off = the page button can't be used.
const X_COLS = 4, X_PER = 12, X_SIDE = { 4: ["✕", "close"], 9: ["▲", "prev"], 14: ["▼", "next"] };
function expanded_slots() {
  const pages = Math.max(1, Math.ceil(st.cands.length / X_PER));
  const out = [];
  let i = st.xpage * X_PER;
  for (let s = 0; s < ALL_SLOTS; s++) {
    if (X_SIDE[s]) {
      const [label, act] = X_SIDE[s];
      const off = (act === "prev" && st.xpage === 0) || (act === "next" && st.xpage >= pages - 1);
      out.push([label, act, off]);
    } else if (i < st.cands.length) out.push([shown(st.cands[i]), i++]);
    else out.push(["", null]);
  }
  return out;
}

function on_expanded(slot) {
  const [, act, off] = expanded_slots()[slot];
  if (off) return;
  if (act === "close") st.expanded = false;
  else if (act === "prev") st.sel = --st.xpage * X_PER;
  else if (act === "next") st.sel = ++st.xpage * X_PER;
  else if (typeof act === "number") {
    clear_selection_text();
    commit(st.cands[act]);
    refresh_cands();
  }
}

// ------------------------------------------------------------ inserting text

// Multi-tap: the same key again always cycles to its next character. Space or
// any other key confirms it (no time limit).
function multitap(id, variants, insert) {
  const t = st.tap;
  if (t && t.id === id) {
    t.i = (t.i + 1) % t.variants.length;
    st.text = t.base;
    insert(t.variants[t.i]);
    return;
  }
  st.tap = { id, base: st.text, variants, i: 0 };
  insert(variants[0]);
}

const EN_CLOSING = /^[,.…:;!?)>]/;
const EN_SPACE_AFTER = new Set([",", ".", "…", ":", ";", "!", "?"]);

function insert_punct(p) {
  if (st.lang === "en") {
    if (EN_CLOSING.test(p) && st.text.endsWith(" ")) st.text = st.text.slice(0, -1); // "word ," -> "word,"
    st.text += p + (EN_SPACE_AFTER.has(p) ? " " : "");
  } else st.text += p;
  clear_filter_cache();
}

function insert_raw(s) {
  st.text += s;
  clear_filter_cache();
}

// Title (caps 1) makes the next letter a capital, then turns itself off
// with the letter after it. Multi-tap on that same letter stays a capital.
let title_at = null;
function insert_letter(s) {
  if (st.caps === 1 && title_at !== null && title_at !== st.text.length) {
    st.caps = 0;
    title_at = null;
  }
  if (st.caps === 2) s = s.toUpperCase();
  else if (st.caps === 1) {
    s = s.toUpperCase();
    title_at = st.text.length;
  } else if (/(^|\s)$/.test(st.text) && en_title_next()) s = s.toUpperCase();
  st.text += s;
}

// Bracket key: if one is open, the close one comes first.
function pair_variants([open, close], base) {
  const depth = chars(base).reduce((d, ch) => d + (ch === open) - (ch === close), 0);
  return depth > 0 ? [close, open] : [open, close];
}

function quote_variants(base) {
  let open = "none";
  const stack = [];
  for (const ch of base) {
    if (ch === "「" || ch === "『") stack.push(ch);
    else if ((ch === "」" || ch === "』") && stack.length) stack.pop();
  }
  if (stack.length) open = stack.at(-1);
  return zh_quote_cycles[open];
}

// ------------------------------------------------------------ keys

// Read the text aloud. Chinese characters (Han, Zhuyin, full-width
// punctuation) use a Chinese voice and Latin letters an English one. Every
// other character (digits, spaces, symbols) has no language of its own: the
// number-language setting decides which voice reads it, so "我有 12 個蘋果"
// can say 十二 instead of "twelve".
const ZH_RUN = /[\p{Script=Han}\u3100-\u312f\u31a0-\u31bf\u3000-\u303f\uff00-\uffef]/u;
const EN_RUN = /[A-Za-z]/;
const LANG_OF = { zh: "zh-TW", en: "en-US" };

// Number-language settings, in the order the Fn bar cycles through them.
//   near  the closest Chinese or English character (the default)
//   ime   the language the keyboard is in now
//   zh    always Chinese        en  always English
const TTS_NUM_MODES = ["near", "ime", "zh", "en"];
const TTS_NUM_LABEL = { near: ["123 ↔", "nearest"], ime: ["123 🌐\uFE0E", "keyboard"], zh: ["123 中", "Chinese"], en: ["123 EN", "English"] };

// Language of each neutral stretch of characters. "near" works per word
// (characters between spaces), so a number is read in one voice: it goes to
// the closer side, and to the left one on a tie.
function resolve_neutral(langs, chars_, mode) {
  const fixed = mode === "zh" || mode === "en" ? LANG_OF[mode] : mode === "ime" ? LANG_OF[st.lang] : null;
  const n = langs.length;
  for (let i = 0; i < n; ) {
    if (langs[i]) { i++; continue; }
    let j = i;
    while (j < n && !langs[j]) j++; // [i, j) has no language of its own
    const left = i > 0 ? langs[i - 1] : null, right = j < n ? langs[j] : null;
    const fallback = left ?? right ?? LANG_OF[st.lang];
    for (let k = i; k < j; ) {
      if (/\s/.test(chars_[k])) { langs[k] = langs[k - 1] ?? fallback; k++; continue; } // a space goes with what is before it
      if (fixed) { langs[k++] = fixed; continue; }
      let e = k;
      while (e < j && !/\s/.test(chars_[e])) e++; // one word: [k, e)
      const dl = left ? k - i + 1 : Infinity, dr = right ? j - e + 1 : Infinity;
      const lang = dl === Infinity && dr === Infinity ? fallback : dl <= dr ? left : right;
      for (; k < e; k++) langs[k] = lang;
    }
    i = j;
  }
  return langs;
}

function speech_runs(text, mode = tts_num) {
  const cs = [...text];
  const langs = resolve_neutral(cs.map((ch) => (ZH_RUN.test(ch) ? LANG_OF.zh : EN_RUN.test(ch) ? LANG_OF.en : null)), cs, mode);
  const runs = [];
  cs.forEach((ch, i) => {
    const last = runs.at(-1);
    if (last && last.lang === langs[i]) last.text += ch;
    else runs.push({ lang: langs[i], text: ch });
  });
  return runs.filter((r) => /[\p{L}\p{N}]/u.test(r.text)); // skip runs of only spaces and symbols
}

function voice_for(lang) {
  const voices = speechSynthesis.getVoices();
  const base = lang.split("-")[0];
  return voices.find((v) => v.lang.replace("_", "-") === lang) ?? voices.find((v) => v.lang.startsWith(base));
}

// Read-aloud settings, set on the candidate bar while the Fn menu is open:
// slower / back to 1× / faster, then the number-language toggle.
// Remembered in this browser when storage is available.
const TTS_RATES = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
let tts_rate = 1, tts_num = "near";
try {
  const r = Number(localStorage.getItem("tts_rate"));
  if (TTS_RATES.includes(r)) tts_rate = r;
  const m = localStorage.getItem("tts_num");
  if (TTS_NUM_MODES.includes(m)) tts_num = m;
} catch {}
function save(key, value) {
  try { localStorage.setItem(key, String(value)); } catch {}
}
function step_tts_rate(d) { // d = -1 slower, +1 faster, 0 back to 1×
  const i = TTS_RATES.indexOf(tts_rate);
  tts_rate = d === 0 ? 1 : TTS_RATES[Math.max(0, Math.min(TTS_RATES.length - 1, i + d))];
  save("tts_rate", tts_rate);
}
function next_tts_num() {
  tts_num = TTS_NUM_MODES[(TTS_NUM_MODES.indexOf(tts_num) + 1) % TTS_NUM_MODES.length];
  save("tts_num", tts_num);
}
// The Fn bar: [label, sub, action, highlighted, kind] for slots 0-4.
function fn_bar() {
  const min = tts_rate === TTS_RATES[0], max = tts_rate === TTS_RATES.at(-1);
  return [
    ["−", "slower", min ? null : () => step_tts_rate(-1)],
    [tts_rate + "×", tts_rate === 1 ? "speed" : "↺ 1×", () => step_tts_rate(0), tts_rate !== 1],
    ["+", "faster", max ? null : () => step_tts_rate(1)],
    [...TTS_NUM_LABEL[tts_num], next_tts_num],
    ["常用", st.lang === "en" ? "phrases" : "常用句", open_common, false, "menu"],
  ];
}

// ------------------------------------------------------------ undo / redo history

const undo_stack = [], redo_stack = [], MAX_HIST = 100;
let cur_hist = { text: "", after: "", tap_base: null };

function record_history() {
  const full = st.text + st.after, prev_full = cur_hist.text + cur_hist.after;
  if (full === prev_full) {
    cur_hist = { text: st.text, after: st.after, tap_base: st.tap ? st.tap.base : null };
    return;
  }
  if (st.tap && cur_hist.tap_base !== null && st.tap.base === cur_hist.tap_base) {
    cur_hist = { text: st.text, after: st.after, tap_base: st.tap.base };
    return;
  }
  undo_stack.push({ text: cur_hist.text, after: cur_hist.after });
  if (undo_stack.length > MAX_HIST) undo_stack.shift();
  redo_stack.length = 0;
  cur_hist = { text: st.text, after: st.after, tap_base: st.tap ? st.tap.base : null };
}

function undo_edit() {
  if (!undo_stack.length) return;
  redo_stack.push({ text: st.text, after: st.after });
  const prev = undo_stack.pop();
  st.text = prev.text;
  st.after = prev.after;
  st.en_buf = ""; st.zh_done = []; st.zh_cur = {}; st.tap = null; st.all_selected = false;
  cur_hist = { text: st.text, after: st.after, tap_base: null };
  clear_filter_cache();
  refresh_cands();
}

function redo_edit() {
  if (!redo_stack.length) return;
  undo_stack.push({ text: st.text, after: st.after });
  const next = redo_stack.pop();
  st.text = next.text;
  st.after = next.after;
  st.en_buf = ""; st.zh_done = []; st.zh_cur = {}; st.tap = null; st.all_selected = false;
  cur_hist = { text: st.text, after: st.after, tap_base: null };
  clear_filter_cache();
  refresh_cands();
}

// ------------------------------------------------------------ common menu & tools menu

const PHRASE_KEY = "phrases_v1", PHRASE_PER = 8;
const phrases = { en: [...DEFAULT_PHRASES.en], zh: [...DEFAULT_PHRASES.zh] };
try {
  const saved = JSON.parse(localStorage.getItem(PHRASE_KEY));
  for (const lang of ["en", "zh"])
    if (Array.isArray(saved?.[lang]) && saved[lang].every((s) => typeof s === "string"))
      phrases[lang] = saved[lang];
} catch {}
function save_phrases() {
  save(PHRASE_KEY, JSON.stringify(phrases));
  globalThis.navigator?.storage?.persist?.().catch?.(() => {});
}

let status_msg = "", status_timer = null;
function flash_status(msg) {
  status_msg = msg;
  clearTimeout(status_timer);
  status_timer = setTimeout(() => {
    status_msg = "";
    draw_text();
  }, 1200);
  draw_text();
}

function format_phrase_label(s) {
  const clean = s.replace(/\s+/g, " ").trim();
  if (/\s/.test(clean)) {
    const d = clean.length > 20 ? clean.slice(0, 19).trimEnd() + "…" : clean;
    if (d.length <= 7) return d;
    let best = -1, best_score = Infinity;
    for (let i = 1; i < d.length - 1; i++) {
      if (d[i] !== " ") continue;
      const score = Math.max(i, d.length - 1 - i);
      if (score < best_score) { best_score = score; best = i; }
    }
    if (best !== -1) return d.slice(0, best) + "\n" + d.slice(best + 1);
    const half = Math.ceil(d.length / 2);
    return d.slice(0, half) + "\n" + d.slice(half);
  }
  const g = chars(clean), ascii = /^[\x20-\x7e]+$/.test(clean);
  const max_n = ascii ? 16 : 10;
  const d = g.length > max_n ? [...g.slice(0, max_n - 1), "…"] : g;
  if (d.length <= (ascii ? 7 : 3)) return d.join("");
  const mid = d.length / 2;
  let brk = -1, best_dist = Infinity;
  for (let i = 1; i <= d.length - 3; i++) {
    if (!/[，、。！？；：,.!?;:]/.test(d[i])) continue;
    const dist = Math.abs(i + 1 - mid);
    if (dist < best_dist) { best_dist = dist; brk = i + 1; }
  }
  if (brk === -1) brk = Math.ceil(d.length / 2);
  return d.slice(0, brk).join("") + "\n" + d.slice(brk).join("");
}

function insert_phrase(phrase) {
  clear_selection_text();
  if (st.phrase_query_from_box && st.phrase_query && (st.text + st.after).trim() === st.phrase_query) {
    st.text = "";
    st.after = "";
    st.phrase_query_from_box = false;
  }
  if (st.lang === "en" && /^[A-Za-z0-9]/.test(phrase) && /[A-Za-z0-9.,!?;:]$/.test(st.text))
    st.text += " ";
  st.text += phrase;
  if (st.lang === "en" && /[A-Za-z.!?,;:]$/.test(phrase) && !st.after.startsWith(" ") && !/https?:\/\/|\S+@\S+/.test(phrase))
    st.text += " ";
  clear_filter_cache();
}

function filtered_phrases() {
  const list = phrases[st.lang], q = st.phrase_query.trim().toLowerCase();
  const pairs = list.map((p, idx) => [p, idx]);
  return q ? pairs.filter(([p]) => p.toLowerCase().includes(q)) : pairs;
}

function clamp_phrase_page() {
  const len = filtered_phrases().length;
  const max_p = Math.max(0, Math.ceil(len / PHRASE_PER) - 1);
  if (st.phrase_page > max_p) st.phrase_page = max_p;
  if (!len) st.phrase_op = "none";
}

function open_common() {
  st.mode = "common";
  st.phrase_page = 0;
  st.phrase_op = "none";
  st.phrase_query = "";
  st.phrase_query_from_box = false;
  refresh_cands();
}

function exit_common() {
  st.phrase_op = "none";
  st.phrase_query = "";
  st.phrase_query_from_box = false;
  st.phrase_page = 0;
  st.mode = "main";
  refresh_cands();
}

function select_all() {
  const full = st.text + st.after;
  if (!full) return;
  st.text = full;
  st.after = "";
  st.all_selected = !st.all_selected;
  if (is_textarea) box.focus({ preventScroll: true });
}

function copy_stay() {
  const text = st.text + st.after;
  if (!text) return;
  navigator.clipboard?.writeText(text);
  flash_status(st.lang === "en" ? "Copied" : "已複製");
  st.all_selected = false;
}

function cut_text() {
  const text = st.text + st.after;
  if (!text) return;
  navigator.clipboard?.writeText(text);
  st.text = "";
  st.after = "";
  st.all_selected = false;
  clear_filter_cache();
  flash_status(st.lang === "en" ? "Cut" : "已剪下");
}

function paste_text() {
  if (navigator.clipboard?.readText) {
    navigator.clipboard.readText().then(
      (clip) => {
        if (clip) {
          clear_selection_text();
          insert_raw(clip);
          flash_status(st.lang === "en" ? "Pasted" : "已貼上");
          draw();
        } else flash_status(st.lang === "en" ? "Empty" : "剪貼簿空白");
      },
      () => open_modal("paste")
    );
  } else open_modal("paste");
}

function visual_lines(full) {
  let avail = Infinity;
  if (is_textarea && measure && box.clientWidth > 0) {
    const cs = getComputedStyle(box);
    const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    if (cs.font && box.clientWidth - pad > 20) {
      measure.font = cs.font;
      avail = box.clientWidth - pad;
    }
  }
  const lines = [];
  let u16 = 0;
  for (const para of full.split("\n")) {
    const pcs = chars(para);
    if (!pcs.length) {
      lines.push({ start: u16, u16s: [u16], xs: [0] });
    } else {
      let line_start = u16, u16s = [u16], xs = [0], w = 0;
      for (const ch of pcs) {
        const cw = Number.isFinite(avail) ? measure.measureText(ch).width : 1;
        if (w + cw > avail && u16s.length > 1) {
          lines.push({ start: line_start, u16s, xs });
          line_start = u16;
          u16s = [u16];
          xs = [0];
          w = 0;
        }
        u16 += ch.length;
        w += cw;
        u16s.push(u16);
        xs.push(w);
      }
      lines.push({ start: line_start, u16s, xs });
    }
    u16 += 1;
  }
  return lines;
}

function move_cursor(dir) {
  const full = st.text + st.after;
  if (!full) return;
  if (dir === "home") { st.text = ""; st.after = full; }
  else if (dir === "end") { st.text = full; st.after = ""; }
  else if (dir === "left") {
    if (st.all_selected) { st.text = ""; st.after = full; }
    else {
      const cs = chars(st.text);
      if (cs.length) { st.after = cs.pop() + st.after; st.text = cs.join(""); }
    }
  } else if (dir === "right") {
    if (st.all_selected) { st.text = full; st.after = ""; }
    else {
      const cs = chars(st.after);
      if (cs.length) { st.text += cs.shift(); st.after = cs.join(""); }
    }
  } else if (dir === "up" || dir === "down") {
    if (st.all_selected) {
      if (dir === "up") { st.text = ""; st.after = full; }
      else { st.text = full; st.after = ""; }
    } else {
      const lines = visual_lines(full), pos = st.text.length;
      let li = 0;
      for (let i = 0; i < lines.length; i++) if (pos >= lines[i].start) li = i;
      let ci = lines[li].u16s.findIndex((u) => u >= pos);
      if (ci === -1) ci = lines[li].u16s.length - 1;
      const cur_x = lines[li].xs[ci];
      let new_pos;
      if (dir === "up") {
        if (li === 0) new_pos = 0;
        else {
          const t = lines[li - 1];
          const max_i = t.u16s.at(-1) === lines[li].start ? Math.max(0, t.u16s.length - 2) : t.u16s.length - 1;
          let best = 0;
          for (let i = 1; i <= max_i; i++)
            if (Math.abs(t.xs[i] - cur_x) < Math.abs(t.xs[best] - cur_x)) best = i;
          new_pos = t.u16s[best];
        }
      } else {
        if (li >= lines.length - 1) new_pos = full.length;
        else {
          const t = lines[li + 1];
          const next_line = lines[li + 2];
          const max_i = next_line && t.u16s.at(-1) === next_line.start ? Math.max(0, t.u16s.length - 2) : t.u16s.length - 1;
          let best = 0;
          for (let i = 1; i <= max_i; i++)
            if (Math.abs(t.xs[i] - cur_x) < Math.abs(t.xs[best] - cur_x)) best = i;
          new_pos = t.u16s[best];
        }
      }
      st.text = full.slice(0, new_pos);
      st.after = full.slice(new_pos);
    }
  }
  st.all_selected = false;
  clear_filter_cache();
  if (is_textarea) box.focus({ preventScroll: true });
}

function google_search() {
  const q = (st.text + st.after).trim();
  if (q) globalThis.open?.("https://www.google.com/search?q=" + encodeURIComponent(q), "_blank", "noopener,noreferrer");
}

function google_translate() {
  const q = (st.text + st.after).trim();
  if (!q) return;
  const tl = ZH_RUN.test(q) ? "en" : "zh-TW";
  globalThis.open?.(`https://translate.google.com/?sl=auto&tl=${tl}&text=${encodeURIComponent(q)}&op=translate`, "_blank", "noopener,noreferrer");
}

function download_txt() {
  const text = st.text + st.after;
  if (!text) return;
  const d = new Date(), pad = (n) => String(n).padStart(2, "0");
  const name = `10k-ime-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click?.();
  setTimeout(() => URL.revokeObjectURL?.(url), 1000);
  flash_status(st.lang === "en" ? "Saved .txt" : "已下載");
}

function copy_fallback(text) {
  navigator.clipboard?.writeText(text);
  flash_status(st.lang === "en" ? "Copied" : "已複製");
  st.all_selected = false;
  draw();
}

function share_text() {
  const text = st.text + st.after;
  if (!text) return;
  if (navigator.share) {
    navigator.share({ text }).then(
      () => { st.all_selected = false; draw(); },
      (err) => { if (err?.name !== "AbortError") copy_fallback(text); }
    );
  } else copy_fallback(text);
}

const TOOLS_PER = 12;

function exit_tools() {
  st.tools_page = 0;
  st.mode = "main";
  refresh_cands();
}

function insert_newline_stay() {
  clear_selection_text();
  insert_raw("\n");
}

function count_chars() {
  const full = st.text + st.after;
  if (!full) return;
  const n = chars(full.replace(/\s/g, "")).length;
  flash_status(st.lang === "en" ? `${n} chars` : `${n} 字`);
}

function delete_line() {
  if (clear_selection_text()) {
    flash_status(st.lang === "en" ? "Line deleted" : "已刪整行");
    return;
  }
  const full = st.text + st.after;
  if (!full) return;
  const line_start = st.text.lastIndexOf("\n") + 1;
  const next_nl = st.after.indexOf("\n");
  if (next_nl !== -1) {
    st.after = full.slice(st.text.length + next_nl + 1);
    st.text = full.slice(0, line_start);
  } else if (line_start > 0) {
    st.text = full.slice(0, line_start - 1);
    st.after = "";
  } else {
    st.text = "";
    st.after = "";
  }
  clear_filter_cache();
  flash_status(st.lang === "en" ? "Line deleted" : "已刪整行");
}

function clean_whitespace() {
  const full = st.text + st.after;
  if (!full) return;
  const cleaned = full
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t\u3000]{2,}/g, " ").replace(/^[ \t\u3000]+|[ \t\u3000]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  st.text = cleaned;
  st.after = "";
  st.all_selected = false;
  clear_filter_cache();
  flash_status(cleaned === full ? (st.lang === "en" ? "Already clean" : "無多餘空白") : (st.lang === "en" ? "Cleaned" : "已整理空白"));
}

const DRAFT_KEY = "ime_draft_v1";
function get_draft() {
  try { return localStorage.getItem(DRAFT_KEY) ?? ""; } catch { return ""; }
}
function save_draft() {
  const full = st.text + st.after;
  if (!full) return;
  save(DRAFT_KEY, full);
  globalThis.navigator?.storage?.persist?.().catch?.(() => {});
  flash_status(st.lang === "en" ? "Draft saved" : "已存草稿");
}
function load_draft() {
  const draft = get_draft();
  if (!draft) return;
  st.text = draft;
  st.after = "";
  st.all_selected = false;
  clear_filter_cache();
  flash_status(st.lang === "en" ? "Draft loaded" : "已讀草稿");
}

function export_phrases() {
  const d = new Date(), pad = (n) => String(n).padStart(2, "0");
  const name = `10k-ime-phrases-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
  const json = JSON.stringify({ version: 1, zh: phrases.zh, en: phrases.en }, null, 2);
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click?.();
  setTimeout(() => URL.revokeObjectURL?.(url), 1000);
  flash_status(st.lang === "en" ? "Exported" : "已匯出");
}

function apply_imported_phrases(raw_json) {
  let data;
  try { data = JSON.parse(raw_json); } catch {
    flash_status(st.lang === "en" ? "Invalid file" : "檔案格式錯誤");
    return false;
  }
  let added = 0;
  const merge_lang = (lang, arr) => {
    if (!Array.isArray(arr)) return;
    const clean = [...new Set(arr.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()))];
    const cur = phrases[lang], defs = DEFAULT_PHRASES[lang];
    const fresh = clean.filter((s) => !cur.includes(s));
    added += fresh.length;
    phrases[lang] = [
      ...fresh.filter((s) => !defs.includes(s)),
      ...cur,
      ...fresh.filter((s) => defs.includes(s)),
    ];
  };
  if (Array.isArray(data)) merge_lang(st.lang, data);
  else if (data && typeof data === "object" && (Array.isArray(data.zh) || Array.isArray(data.en))) {
    merge_lang("zh", data.zh);
    merge_lang("en", data.en);
  } else {
    flash_status(st.lang === "en" ? "Invalid file" : "檔案格式錯誤");
    return false;
  }
  save_phrases();
  st.phrase_page = 0;
  flash_status(added ? (st.lang === "en" ? `Imported ${added}` : `已匯入 ${added} 句`) : (st.lang === "en" ? "Up to date" : "無新句子"));
  draw();
  return true;
}

const phrase_file = $("phrase-file");
phrase_file?.addEventListener("change", () => {
  const file = phrase_file.files?.[0];
  if (!file) return;
  file.text().then(apply_imported_phrases, () => flash_status(st.lang === "en" ? "Read failed" : "讀取失敗"));
});

function import_phrases() {
  if (!phrase_file) return;
  phrase_file.value = "";
  phrase_file.click();
}

function insert_date() {
  clear_selection_text();
  const d = new Date(), pad = (n) => String(n).padStart(2, "0");
  insert_raw(`${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`);
  flash_status(st.lang === "en" ? "Date added" : "已插入日期");
}

function insert_time() {
  clear_selection_text();
  const d = new Date(), pad = (n) => String(n).padStart(2, "0");
  if (/\d{4}\/\d{2}\/\d{2}$/.test(st.text)) st.text += " ";
  insert_raw(`${pad(d.getHours())}:${pad(d.getMinutes())}`);
  flash_status(st.lang === "en" ? "Time added" : "已插入時間");
}

function replace_all_text(find_str, rep_str) {
  if (!find_str) return false;
  const full = st.text + st.after;
  const parts = full.split(find_str), count = parts.length - 1;
  if (!count) {
    flash_status(st.lang === "en" ? "Not found" : "找不到內容");
    return false;
  }
  st.text = parts.join(rep_str);
  st.after = "";
  st.all_selected = false;
  clear_filter_cache();
  flash_status(st.lang === "en" ? `Replaced ${count}` : `已取代 ${count} 處`);
  return true;
}

function cycle_text_case() {
  const full = st.text + st.after;
  if (!/[A-Za-z]/.test(full)) return;
  const p = st.text.length;
  let res, msg;
  if (full === full.toUpperCase()) {
    res = full.toLowerCase();
    msg = st.lang === "en" ? "lowercase" : "全小寫";
  } else if (full === full.toLowerCase()) {
    const titled = full.replace(/\b[a-z]/g, (c) => c.toUpperCase());
    if (titled !== full.toUpperCase()) {
      res = titled;
      msg = st.lang === "en" ? "Title Case" : "首字大寫";
    } else {
      res = full.toUpperCase();
      msg = st.lang === "en" ? "UPPERCASE" : "全大寫";
    }
  } else {
    res = full.toUpperCase();
    msg = st.lang === "en" ? "UPPERCASE" : "全大寫";
  }
  st.text = res.slice(0, p);
  st.after = res.slice(p);
  clear_filter_cache();
  flash_status(msg);
}

function toggle_numbered_list() {
  const full = st.text + st.after;
  if (!full) return;
  const lines = full.split("\n"), non_empty = lines.filter((l) => l.trim());
  if (!non_empty.length) return;
  const all_num = non_empty.every((l) => /^\d+\.\s+/.test(l));
  let n = 1;
  st.text = lines.map((l) => {
    if (!l.trim()) return l;
    if (all_num) return l.replace(/^\d+\.\s+/, "");
    return `${n++}. ${l.replace(/^(?:[•\-*]|\d+\.)\s+/, "")}`;
  }).join("\n");
  st.after = "";
  st.all_selected = false;
  clear_filter_cache();
  flash_status(all_num ? (st.lang === "en" ? "Unnumbered" : "已取消編號") : (st.lang === "en" ? "Numbered" : "已加編號"));
}

function toggle_bullet_list() {
  const full = st.text + st.after;
  if (!full) return;
  const lines = full.split("\n"), non_empty = lines.filter((l) => l.trim());
  if (!non_empty.length) return;
  const all_bul = non_empty.every((l) => /^•\s+/.test(l));
  st.text = lines.map((l) => {
    if (!l.trim()) return l;
    if (all_bul) return l.replace(/^•\s+/, "");
    return `• ${l.replace(/^(?:[•\-*]|\d+\.)\s+/, "")}`;
  }).join("\n");
  st.after = "";
  st.all_selected = false;
  clear_filter_cache();
  flash_status(all_bul ? (st.lang === "en" ? "Unbulleted" : "已取消項目") : (st.lang === "en" ? "Bulleted" : "已加項目"));
}

function duplicate_line() {
  const full = st.text + st.after;
  if (!full) return;
  const line_start = st.text.lastIndexOf("\n") + 1;
  const next_nl = st.after.indexOf("\n");
  const line_end = next_nl === -1 ? full.length : st.text.length + next_nl;
  const cur_line = full.slice(line_start, line_end);
  const col = st.text.length - line_start;
  const updated = full.slice(0, line_end) + "\n" + cur_line + full.slice(line_end);
  const new_pos = line_end + 1 + col;
  st.text = updated.slice(0, new_pos);
  st.after = updated.slice(new_pos);
  st.all_selected = false;
  clear_filter_cache();
  flash_status(st.lang === "en" ? "Line duplicated" : "已複製本行");
}

function dedupe_lines() {
  const full = st.text + st.after;
  if (!full) return;
  const seen = new Set();
  let removed = 0;
  const out = [];
  for (const l of full.split("\n")) {
    if (!l.trim()) { out.push(l); continue; }
    if (seen.has(l)) removed++;
    else { seen.add(l); out.push(l); }
  }
  st.text = out.join("\n");
  st.after = "";
  st.all_selected = false;
  clear_filter_cache();
  flash_status(removed ? (st.lang === "en" ? `Removed ${removed}` : `已去重 ${removed} 行`) : (st.lang === "en" ? "No duplicates" : "無重複行"));
}

function share_line() {
  const q = (st.text + st.after).trim();
  if (q) globalThis.open?.("https://line.me/R/share?text=" + encodeURIComponent(q), "_blank", "noopener,noreferrer");
}

function search_maps() {
  const q = (st.text + st.after).trim();
  if (q) globalThis.open?.("https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(q), "_blank", "noopener,noreferrer");
}

function search_youtube() {
  const q = (st.text + st.after).trim();
  if (q) globalThis.open?.("https://www.youtube.com/results?search_query=" + encodeURIComponent(q), "_blank", "noopener,noreferrer");
}

function send_email() {
  const full = st.text + st.after, q = full.trim();
  if (!q) return;
  const subj = chars(q.split("\n")[0]).slice(0, 40).join("");
  globalThis.open?.(`mailto:?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(full)}`, "_self");
}

function tools_items() {
  const full = st.text + st.after, empty = !full, has_q = !!full.trim(), has_alpha = /[A-Za-z]/.test(full);
  const no_left = empty || (!st.all_selected && !st.text.length);
  const no_right = empty || (!st.all_selected && !st.after.length);
  return [
    { label: "復原", sub: "undo", run: undo_edit, off: !undo_stack.length },
    { label: "重做", sub: "redo", run: redo_edit, off: !redo_stack.length },
    { label: "換行", sub: "↵", run: insert_newline_stay },
    { label: "分享", sub: "share", run: share_text, off: empty },
    { label: "全選", sub: "select", run: select_all, off: empty, on: st.all_selected },
    { label: "複製", sub: "copy", run: copy_stay, off: empty },
    { label: "剪下", sub: "cut", run: cut_text, off: empty, kind: "edit" },
    { label: "貼上", sub: "paste", run: paste_text },
    { label: "最前", sub: "start", run: () => move_cursor("home"), off: no_left },
    { label: "◀", sub: "左移", run: () => move_cursor("left"), off: no_left },
    { label: "▶", sub: "右移", run: () => move_cursor("right"), off: no_right },
    { label: "最後", sub: "end", run: () => move_cursor("end"), off: no_right },
    { label: "↑", sub: "上移", run: () => move_cursor("up"), off: no_left },
    { label: "↓", sub: "下移", run: () => move_cursor("down"), off: no_right },
    { label: "刪整行", sub: "line", run: delete_line, off: empty, kind: "edit" },
    { label: "整空白", sub: "trim", run: clean_whitespace, off: empty },
    { label: "存草稿", sub: "save", run: save_draft, off: empty },
    { label: "讀草稿", sub: "load", run: load_draft, off: !get_draft() },
    { label: "匯出句", sub: "export", run: export_phrases, off: !phrases.zh.length && !phrases.en.length },
    { label: "匯入句", sub: "import", run: import_phrases },
    { label: "搜尋", sub: "Google", run: google_search, off: !has_q },
    { label: "翻譯", sub: "translate", run: google_translate, off: !has_q },
    { label: "下載", sub: ".txt", run: download_txt, off: empty },
    { label: "字數", sub: "count", run: count_chars, off: empty },
    { label: "日期", sub: "date", run: insert_date },
    { label: "時間", sub: "time", run: insert_time },
    { label: "取代", sub: "replace", run: () => open_modal("replace"), off: empty },
    { label: "大小寫", sub: "Aa", run: cycle_text_case, off: !has_alpha },
    { label: "編號", sub: "1. 2.", run: toggle_numbered_list, off: !has_q },
    { label: "項目", sub: "•", run: toggle_bullet_list, off: !has_q },
    { label: "複本行", sub: "dup", run: duplicate_line, off: empty },
    { label: "去重行", sub: "uniq", run: dedupe_lines, off: !has_q },
    { label: "LINE", sub: "傳送", run: share_line, off: !has_q },
    { label: "地圖", sub: "Maps", run: search_maps, off: !has_q },
    { label: "影音", sub: "YouTube", run: search_youtube, off: !has_q },
    { label: "寄信", sub: "Email", run: send_email, off: !has_q },
  ];
}

function tools_bar() {
  const items = tools_items(), start = st.tools_page * TOOLS_PER;
  const slot = (c) => {
    const it = items[start + c];
    return it ? [it.label, it.sub, it.off ? null : it.run, !!it.on, it.kind ?? "action"] : ["", "", null];
  };
  return [slot(0), slot(1), slot(2), slot(3), [SYM.exit, "", exit_tools, false, "fn"]];
}

function tools_layout() {
  const items = tools_items();
  const pages = Math.max(1, Math.ceil(items.length / TOOLS_PER));
  const start = st.tools_page * TOOLS_PER;
  const slot = (k) => {
    const it = items[start + k];
    if (!it) return K("", "empty");
    const act = it.kind === "edit" ? "tool_edit" : "tool";
    return { ...K(it.label, act, start + k, !!it.off), sub: it.sub, on: !!it.on };
  };
  return [
    [slot(4), slot(5), slot(6), slot(7), K("▲", "tools_page", -1, st.tools_page === 0)],
    [slot(8), slot(9), slot(10), slot(11), { ...K("▼", "tools_page", 1, st.tools_page >= pages - 1), sub: `${st.tools_page + 1}/${pages}` }],
  ];
}

function store_phrase(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const list = phrases[st.lang];
  const existing = list.indexOf(trimmed);
  if (existing !== -1) list.splice(existing, 1);
  list.unshift(trimmed);
  save_phrases();
  st.phrase_query = "";
  st.phrase_query_from_box = false;
  st.phrase_op = "none";
  st.phrase_page = 0;
  flash_status(st.lang === "en" ? "Saved" : "已儲存");
  return true;
}

function update_phrase(idx, raw) {
  const trimmed = raw.trim(), list = phrases[st.lang];
  if (!trimmed || idx < 0 || idx >= list.length) return false;
  list[idx] = trimmed;
  const dup = list.findIndex((p, i) => i !== idx && p === trimmed);
  if (dup !== -1) list.splice(dup, 1);
  save_phrases();
  st.phrase_op = "none";
  clamp_phrase_page();
  flash_status(st.lang === "en" ? "Updated" : "已修改");
  return true;
}

const phrase_modal = $("phrase-modal");
const phrase_input = $("phrase-input");
const phrase_replace = $("phrase-replace");
const phrase_cancel = $("phrase-cancel");
const phrase_more = $("phrase-more");
const phrase_save = $("phrase-save");
let modal_mode = "add", edit_idx = -1;

function open_modal(mode, idx = -1) {
  if (!phrase_modal || !phrase_input) return false;
  modal_mode = mode;
  edit_idx = idx;
  if (phrase_replace) phrase_replace.hidden = mode !== "replace";
  phrase_input.rows = mode === "replace" ? 2 : 3;
  if (mode === "add") {
    phrase_input.placeholder = st.lang === "en" ? "Type or paste a phrase…" : "輸入或貼上常用句…";
    phrase_input.value = "";
    if (phrase_more) { phrase_more.hidden = false; phrase_more.textContent = st.lang === "en" ? "Save & Next +" : "儲存並繼續＋"; }
    if (phrase_save) phrase_save.textContent = st.lang === "en" ? "Save" : "儲存";
  } else if (mode === "edit") {
    phrase_input.placeholder = st.lang === "en" ? "Edit phrase…" : "修改常用句…";
    phrase_input.value = phrases[st.lang][idx] ?? "";
    if (phrase_more) phrase_more.hidden = true;
    if (phrase_save) phrase_save.textContent = st.lang === "en" ? "Update" : "儲存修改";
  } else if (mode === "search") {
    phrase_input.placeholder = st.lang === "en" ? "Search phrases…" : "輸入關鍵字查詢常用句…";
    phrase_input.value = st.phrase_query;
    if (phrase_more) { phrase_more.hidden = false; phrase_more.textContent = st.lang === "en" ? "Show All" : "顯示全部"; }
    if (phrase_save) phrase_save.textContent = st.lang === "en" ? "Search" : "查詢";
  } else if (mode === "paste") {
    phrase_input.placeholder = st.lang === "en" ? "Long-press here to paste…" : "請在此長按貼上文字…";
    phrase_input.value = "";
    if (phrase_more) phrase_more.hidden = true;
    if (phrase_save) phrase_save.textContent = st.lang === "en" ? "Paste" : "貼上";
  } else if (mode === "replace") {
    phrase_input.placeholder = st.lang === "en" ? "Find text…" : "尋找文字…";
    phrase_input.value = "";
    if (phrase_replace) {
      phrase_replace.placeholder = st.lang === "en" ? "Replace with (empty = delete)…" : "取代為（留空＝刪除）…";
      phrase_replace.value = "";
    }
    if (phrase_more) phrase_more.hidden = true;
    if (phrase_save) phrase_save.textContent = st.lang === "en" ? "Replace All" : "全部取代";
  }
  if (phrase_cancel) phrase_cancel.textContent = st.lang === "en" ? "Cancel" : "取消";
  phrase_modal.hidden = false;
  phrase_input.focus();
  return true;
}

function close_phrase_modal() {
  if (!phrase_modal) return;
  phrase_modal.hidden = true;
  if (is_textarea) box.focus({ preventScroll: true });
  draw();
}

phrase_cancel?.addEventListener("click", close_phrase_modal);
phrase_more?.addEventListener("click", () => {
  if (!phrase_input) return;
  if (modal_mode === "add") {
    if (store_phrase(phrase_input.value)) {
      phrase_input.value = "";
      draw();
    }
    phrase_input.focus();
  } else if (modal_mode === "search") {
    st.phrase_query = "";
    st.phrase_query_from_box = false;
    st.phrase_page = 0;
    close_phrase_modal();
  }
});
phrase_save?.addEventListener("click", () => {
  if (!phrase_input) return close_phrase_modal();
  if (modal_mode === "add") store_phrase(phrase_input.value);
  else if (modal_mode === "edit") update_phrase(edit_idx, phrase_input.value);
  else if (modal_mode === "search") {
    st.phrase_query = phrase_input.value.trim();
    st.phrase_query_from_box = false;
    st.phrase_page = 0;
    if (st.phrase_query && !filtered_phrases().length) flash_status(st.lang === "en" ? "No match" : "無符合");
  } else if (modal_mode === "paste" && phrase_input.value) {
    clear_selection_text();
    insert_raw(phrase_input.value);
    flash_status(st.lang === "en" ? "Pasted" : "已貼上");
  } else if (modal_mode === "replace") {
    replace_all_text(phrase_input.value, phrase_replace?.value ?? "");
  }
  close_phrase_modal();
});
phrase_input?.addEventListener("keydown", (e) => {
  if (modal_mode === "search" && e.key === "Enter") {
    e.preventDefault();
    phrase_save?.click();
  }
});
phrase_modal?.addEventListener("click", (e) => {
  if (e.target === phrase_modal) close_phrase_modal();
});

function add_phrase() {
  const trimmed = (st.text + st.after).trim();
  if (!trimmed) {
    open_modal("add");
    return;
  }
  if (phrases[st.lang].includes(trimmed)) {
    flash_status(st.lang === "en" ? "Already saved" : "已存在");
    return;
  }
  store_phrase(trimmed);
}

function search_phrase() {
  if (st.phrase_query) {
    st.phrase_query = "";
    st.phrase_query_from_box = false;
    st.phrase_page = 0;
    flash_status(st.lang === "en" ? "Show all" : "顯示全部");
    return;
  }
  const trimmed = (st.text + st.after).trim();
  if (!trimmed) {
    open_modal("search");
    return;
  }
  st.phrase_query = trimmed;
  st.phrase_query_from_box = true;
  st.phrase_page = 0;
  const n = filtered_phrases().length;
  flash_status(n ? (st.lang === "en" ? `${n} found` : `找到 ${n} 句`) : (st.lang === "en" ? "No match" : "無符合"));
}

function can_reset_phrases() {
  const list = phrases[st.lang];
  return DEFAULT_PHRASES[st.lang].some((p) => !list.includes(p));
}

function reset_phrases() {
  const list = phrases[st.lang], defs = DEFAULT_PHRASES[st.lang];
  phrases[st.lang] = [...list.filter((p) => !defs.includes(p)), ...defs];
  save_phrases();
  flash_status(st.lang === "en" ? "Restored" : "已還原");
}

function common_bar() {
  const full = st.text + st.after, trimmed = full.trim(), list = phrases[st.lang];
  const shown_list = filtered_phrases();
  const in_list = !!trimmed && list.includes(trimmed);
  const add_sub = !trimmed ? "new" : in_list ? (st.lang === "en" ? "saved" : "已存在") : (st.lang === "en" ? "from box" : "存輸入");
  const del_on = st.phrase_op === "del", edit_on = st.phrase_op === "edit";
  const short_sub = (s) => (chars(s).length > 5 ? chars(s).slice(0, 4).join("") + "…" : s);
  const q_sub = st.phrase_query
    ? "✕" + short_sub(st.phrase_query)
    : trimmed
      ? short_sub(trimmed)
      : "search";
  return [
    del_on
      ? ["↺預設", "reset", can_reset_phrases() ? reset_phrases : null, false, "action"]
      : ["新增", add_sub, () => { st.phrase_op = "none"; add_phrase(); }, false, "action"],
    del_on
      ? ["完成", "done", () => (st.phrase_op = "none"), true, "edit"]
      : ["刪除", "delete", shown_list.length ? () => (st.phrase_op = "del") : null, false, "action"],
    edit_on
      ? ["完成", "done", () => (st.phrase_op = "none"), true, "tone"]
      : ["修改", "edit", shown_list.length ? () => (st.phrase_op = "edit") : null, false, "action"],
    ["查詢", q_sub, () => { st.phrase_op = "none"; search_phrase(); }, !!st.phrase_query, "action"],
    [SYM.exit, "", exit_common, false, "fn"],
  ];
}

function common_layout() {
  const list = filtered_phrases();
  const pages = Math.max(1, Math.ceil(list.length / PHRASE_PER));
  const start = st.phrase_page * PHRASE_PER;
  const act = st.phrase_op === "del" ? "phrase_del" : st.phrase_op === "edit" ? "phrase_edit" : "phrase";
  const slot = (k) => {
    const item = list[start + k];
    return item ? K(format_phrase_label(item[0]), act, item[1]) : K("", "empty");
  };
  return [
    [slot(0), slot(1), slot(2), slot(3), K("▲", "phrase_page", -1, st.phrase_page === 0)],
    [slot(4), slot(5), slot(6), slot(7), { ...K("▼", "phrase_page", 1, st.phrase_page >= pages - 1), sub: `${st.phrase_page + 1}/${pages}` }],
  ];
}

function speak() {
  if (!("speechSynthesis" in globalThis)) return;
  speechSynthesis.cancel(); // pressing again restarts instead of queueing twice
  for (const { lang, text } of speech_runs(st.text + st.after)) {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang;
    u.rate = tts_rate;
    const v = voice_for(lang);
    if (v) u.voice = v;
    speechSynthesis.speak(u);
  }
}
globalThis.speechSynthesis?.getVoices(); // the voice list loads lazily in some browsers

function on_key(id, key) {
  if (key.off) return;
  st.just_done = false; // any key ends browsing the suggestions (committing sets it again)
  const tapping = st.tap; // a multi-tap character waiting to be confirmed
  if (!["tap", "raw", "letter", "pair", "quote"].includes(key.act)) st.tap = null;
  const c = st.zh_cur;
  switch (key.act) {
    // ---- English main
    case "key":
      clear_selection_text();
      st.en_buf += key.val;
      break;
    // ---- shared main
    case "space":
      if (clear_selection_text()) {
        if (!tapping) insert_raw(" ");
        break;
      }
      if (st.mode === "main" && st.lang === "en" && st.en_buf) {
        if (st.cands.length) commit(st.cands[st.sel] ?? st.cands[0]); // keys that match no word stay for backspace
      } else if (st.mode === "main" && st.lang === "zh" && zh_composing()) {
        if (st.cands.length) commit(st.cands[st.sel] ?? st.cands[0]);
      } else if (st.mode === "main" && st.sel_moved && st.cands[st.sel]) {
        commit(st.cands[st.sel]); // a suggestion picked with the arrows
      } else if (!tapping) insert_raw(" "); // with a multi-tap character waiting, Space only confirms it
      break;
    case "bs":
      if (clear_selection_text()) break;
      if (st.mode === "main" && st.lang === "en" && st.en_buf) st.en_buf = st.en_buf.slice(0, -1);
      else if (st.mode === "main" && st.lang === "zh" && zh_composing()) zh_back();
      else if (st.mode === "main") delete_back();
      else if (tapping) { // multi-tap modes: one character at a time; a waiting one goes first
        st.text = tapping.base;
        clear_filter_cache();
      } else delete_last_char();
      break;
    case "fn":
      commit_pending();
      st.mode = "fn";
      break;
    case "punc": // Chinese main row: straight to punctuation
      commit_pending();
      st.mode = "punc";
      break;
    // ---- Chinese main
    case "zh_group":
      clear_selection_text();
      c.group = key.val; // pressing another group switches without backspace
      delete c.initial;
      delete c.ini_label;
      break;
    case "zh_initial":
      clear_selection_text();
      [c.initial, c.ini_label] = key.val;
      break;
    case "zh_vowel":
      c.vowel = key.val;
      break;
    case "zh_coda":
      c.coda = key.val;
      break;
    case "zh_tone":
      c.tone = key.val;
      st.zh_done.push(c);
      st.zh_cur = {};
      break;
    case "zh_wild": // end the syllable at its consonant; next comes another consonant
      c.wild = true;
      st.zh_done.push(c);
      st.zh_cur = {};
      break;
    // ---- fn menu
    case "exit":
      st.mode = "main";
      break;
    case "mode":
      st.mode = key.val;
      if (key.val === "tools") st.tools_page = 0;
      break;
    case "newline":
      clear_selection_text();
      insert_raw("\n");
      st.mode = "main";
      break;
    case "lang":
      st.lang = st.lang === "en" ? "zh" : "en";
      save("ime_lang", st.lang);
      st.mode = "main";
      break;
    case "clear":
      st.text = "";
      st.after = "";
      st.all_selected = false;
      clear_filter_cache();
      st.mode = "main";
      break;
    case "copy":
      navigator.clipboard?.writeText(st.text + st.after);
      st.all_selected = false;
      st.mode = "main";
      break;
    case "tts": // stays in the menu, like caps
      speak();
      break;
    case "caps": // stays in the menu so it can be pressed again
      st.caps = (st.caps + 1) % 3;
      title_at = null;
      break;
    // ---- common menu
    case "phrase":
      insert_phrase(phrases[st.lang][key.val]);
      break;
    case "phrase_del":
      phrases[st.lang].splice(key.val, 1);
      save_phrases();
      clamp_phrase_page();
      break;
    case "phrase_edit":
      open_modal("edit", key.val);
      break;
    case "phrase_page":
      st.phrase_page += key.val;
      break;
    // ---- tools menu
    case "tool":
    case "tool_edit":
      tools_items()[key.val]?.run();
      break;
    case "tools_page":
      st.tools_page += key.val;
      break;
    case "empty":
      break;
    // ---- multi-tap modes ("classic")
    case "tap":
      clear_selection_text();
      multitap(id, key.val, insert_punct);
      break;
    case "raw":
      clear_selection_text();
      multitap(id, key.val, insert_raw);
      break;
    case "letter":
      clear_selection_text();
      multitap(id, key.val, insert_letter);
      break;
    case "pair":
      clear_selection_text();
      multitap(id, st.tap?.id === id ? st.tap.variants : pair_variants(key.val, st.text), insert_punct);
      break;
    case "quote":
      clear_selection_text();
      multitap(id, st.tap?.id === id ? st.tap.variants : quote_variants(st.text), insert_punct);
      break;
  }
  if (key.act !== "none" && key.act !== "empty") refresh_cands();
}

// ------------------------------------------------------------ drawing

// Key color groups (style.css colors buttons by data-kind).
const KIND = {
  key: "group", // English letter-group keys reuse the Zhuyin consonant-group color
  letter: "input", raw: "input", zh_initial: "input",
  zh_group: "group", zh_vowel: "vowel", zh_coda: "coda", zh_tone: "tone", zh_wild: "tone",
  tap: "punc", pair: "punc", quote: "punc", space: "space",
  // Function keys, by what they do:
  //   menu    opens another set of keys (Fn, 123, ?!, abc…, "…" in the bar)
  //   edit    changes the text right away (⌫, ↵, ⌧)
  //   action  leaves the text alone: ⇧, ⧉, 🔊, 🌐, ✕ (closes the candidate list)
  //   fn      Fn and ✕, which share the top-left corner: their own color
  fn: "fn", exit: "fn", mode: "menu", punc: "menu",
  bs: "edit", newline: "edit", clear: "edit",
  lang: "action", caps: "action", copy: "action", tts: "action", none: "none",
  phrase: "cand", phrase_del: "edit", phrase_edit: "tone", phrase_page: "menu", empty: "empty",
  tool: "action", tool_edit: "edit", tools_page: "menu",
};

// Label sizes. All keys share one size (and the candidates another), so "T"
// is not huge next to "LMN": the size that fits the middle label. Labels
// longer than that shrink on their own instead of shrinking every key.
const measure = document.createElement?.("canvas")?.getContext?.("2d");
// Largest label: a share of the button height and of its width, so a
// one-glyph key ("Fn", "ㄅ") isn't far bigger than a word ("Space").
const KEY_MAX = [0.4, 0.46], CAND_MAX = [0.46, 0.62], ROOM_W = 0.86;
// Zhuyin and tone marks are drawn small inside their em box; scale them up
// so they look as big as the Latin and Han labels next to them.
// Full-width punctuation (，。「」) is small for the same reason.
const ZHUYIN = /^[\u3100-\u312f\u31a0-\u31bf/\s]+$/u, TONES = /^[ˇˋˊ˙ˉ]+$/u;
const CJK_PUNCT = /^[\u3000-\u303f\uff00-\uff65…—\s]+$/u;
// Some key symbols are small glyphs too.
const SYMBOL_SCALE = { [SYM.space]: 1.8, [SYM.tts]: 1.3, [SYM.lang]: 1.2, [SYM.copy]: 1.15, [SYM.newline]: 1.15 };
const glyph_scale = (t) =>
  SYMBOL_SCALE[t] ?? (TONES.test(t) ? 2.4 : ZHUYIN.test(t) || CJK_PUNCT.test(t) ? 1.3 : 1);

// h: the height to size against (the shortest button of the group, so a
// shorter row doesn't end up with smaller labels than the rows below it).
// A label is the main text plus, for some Chinese keys, a smaller second line
// with the other sounds the key leads to. The main text is sized like any
// other key; the second line is half its size, smaller if it is too wide.
const SUB_EM = 0.5; // size of the second line, relative to the main text

function set_label(el, label, sub = "") {
  el.textContent = label;
  if (sub) {
    el.append(document.createElement("br")); // own line even if the stylesheet is stale
    const s = document.createElement("span");
    s.className = "sub";
    s.textContent = sub;
    el.append(s);
    el.dataset.sub = sub;
  } else delete el.dataset.sub;
}

const main_text = (el) => (el.dataset.sub ? el.firstChild.textContent : el.innerText);

function fit_size(el, [h_share, w_share], h = el.clientHeight) {
  const text = main_text(el);
  if (!measure || !text || !el.clientWidth) return [Infinity, Infinity];
  const cs = getComputedStyle(el);
  measure.font = `${cs.fontWeight} 100px ${cs.fontFamily}`;
  const lines = text.split("\n");
  const w = Math.max(...lines.map((l) => measure.measureText(l).width)) / 100; // width per 1px of font size
  const rows = lines.length + (el.dataset.sub ? SUB_EM : 0); // room for one small line; more if it fits
  const fits = (el.clientWidth * ROOM_W) / Math.max(w, 0.01); // widest size that fits
  const high = (h * 0.8) / (rows * 1.15); // two lines must fit too
  return [Math.min(h * h_share, el.clientWidth * w_share, fits, high), Math.min(fits, high)];
}

// Second line: SUB_EM of the main size, or smaller to fit the key's width.
// If that comes out much smaller, the list is split over more lines (at the
// dots), as many as fit under the main text.
function fit_sub(el, main_px, row_px = main_px) {
  const sub = el.querySelector(".sub");
  if (!sub || !measure) return;
  measure.font = `400 100px ${getComputedStyle(el).fontFamily}`;
  const room_w = el.clientWidth * ROOM_W, want = row_px * SUB_EM;
  const room_h = el.clientHeight * 0.85 - main_px * 1.15;
  const parts = el.dataset.sub.split("·");
  const split = (n) => {
    const per = Math.ceil(parts.length / n), out = [];
    for (let i = 0; i < parts.length; i += per) out.push(parts.slice(i, i + per).join("·"));
    return out;
  };
  const size_for = (lines) => Math.min(want, room_h / (lines.length * 1.2),
    room_w / Math.max(...lines.map((l) => measure.measureText(l).width / 100), 0.01));
  let best = split(1), best_size = size_for(best);
  if (best_size < want * 0.6)
    for (let n = 2; n <= parts.length; n++) {
      const lines = split(n), size = size_for(lines);
      if (size > best_size * 1.1) [best, best_size] = [lines, size];
    }
  sub.textContent = best.join("\n");
  sub.style.fontSize = Math.max(9, best_size) + "px";
  // The estimate above can miss (fonts, padding): shrink until it really fits.
  const box = el.getBoundingClientRect(), pad = el.clientHeight * 0.06;
  for (let i = 0; i < 12 && sub.getBoundingClientRect().bottom > box.bottom - pad; i++) {
    const now = parseFloat(sub.style.fontSize);
    if (now > 8) sub.style.fontSize = now * 0.9 + "px";
    else el.style.fontSize = parseFloat(el.style.fontSize) * 0.9 + "px"; // last resort: smaller main text
  }
}

// A long Zhuyin label ("ㄚㄞㄠㄢㄤ") on one line gets tiny; put it on two.
function maybe_wrap(el, max) {
  if (el.dataset.sub) return;
  const g = chars(el.innerText);
  if (g.length < 4 || /[\sA-Za-z0-9]/.test(el.innerText) || TONES.test(el.innerText)) return;
  const half = Math.ceil(g.length / 2);
  const [, one] = fit_size(el, max);
  const keep = el.innerText;
  el.innerText = g.slice(0, half).join("") + "\n" + g.slice(half).join("");
  const [, two] = fit_size(el, max);
  if (two < one * 1.2) el.innerText = keep;
}

function fit_group(els, max, wrap = false) {
  if (wrap) els.forEach((el) => maybe_wrap(el, max));
  const h = Math.min(...els.map((el) => el.clientHeight));
  const sizes = els.map((el) => fit_size(el, max, h));
  const finite = sizes.map(([cap]) => cap).filter(Number.isFinite).sort((x, y) => x - y);
  if (!finite.length) return;
  const shared = finite[Math.floor((finite.length - 1) / 2)];
  els.forEach((el, i) => {
    const multi = el.innerText.includes("\n") || !!el.dataset.sub;
    const k = Math.min(glyph_scale(main_text(el)), multi ? 1.3 : Infinity), [cap, fits] = sizes[i];
    const size = Math.max(11, Math.min(shared, cap) * k <= fits ? Math.min(shared, cap) * k : fits);
    el.style.fontSize = size + "px";
    fit_sub(el, size, shared * k); // second line follows the row's size, not a squeezed label
  });
}

function fit_all() {
  const row = (r) => [0, 1, 2, 3, 4].map((c) => $("" + r + c));
  if (st.expanded) fit_group([...row(0), ...row(1), ...row(2)], CAND_MAX);
  else if (st.mode === "common") {
    fit_group(row(0), CAND_MAX);
    fit_group([...row(1), ...row(2)], CAND_MAX);
  } else if (st.mode === "tools") {
    fit_group(row(0), CAND_MAX);
    fit_group([...row(1), ...row(2)], KEY_MAX);
  } else {
    fit_group(row(0), CAND_MAX);
    fit_group([...row(1), ...row(2)], KEY_MAX, true);
  }
}

function draw_buttons() {
  if (st.expanded) {
    expanded_slots().forEach(([label, act, off], s) => {
      const el = $("" + Math.floor(s / 5) + (s % 5));
      set_label(el, label);
      el.disabled = !!off;
      el.classList.remove("on");
      el.classList.toggle("off", !!off);
      el.classList.toggle("first", act === st.sel);
      el.dataset.kind = typeof act === "number" ? "cand" : act === null ? "empty" : act === "close" ? "action" : "menu";
    });
    return fit_all();
  }
  const lay = layout();
  for (let i = 0; i < 2; i++)
    for (let j = 0; j < 5; j++) {
      const el = $("" + (i + 1) + j), key = lay[i][j];
      set_label(el, key.label, key.sub);
      el.disabled = !!key.off;
      el.classList.toggle("off", !!key.off);
      el.classList.toggle("on", !!key.on);
      el.classList.remove("first"); // left over from the expanded list
      el.dataset.kind = KIND[key.act] ?? "input";
    }

  const bar = active_bar();
  if (bar) { // no suggestions in the menu: the bar holds settings, common actions, or tools
    bar.forEach(([label, sub, act, on, kind], i) => {
      const el = $("0" + i);
      set_label(el, label, sub);
      el.disabled = !!label && !act;
      el.dataset.kind = !label ? "empty" : act ? (kind ?? "action") : "none";
      el.classList.toggle("off", !!label && !act);
      el.classList.toggle("first", false);
      el.classList.toggle("on", !!on);
    });
    return fit_all();
  }
  const per = per_page(), start = st.page * per;
  for (let i = 0; i < SLOTS; i++) {
    const el = $("0" + i);
    set_label(el, "");
    el.disabled = false;
    el.classList.remove("on", "off"); // left over from the Fn bar
    el.dataset.kind = "cand";
    if (st.cands.length > SLOTS && i === SLOTS - 1) {
      el.innerText = "…";
      el.dataset.kind = "menu";
    } else el.innerText = start + i < st.cands.length ? shown(st.cands[start + i]) : "";
    if (el.innerText === "") el.dataset.kind = "empty";
    el.classList.toggle("first", el.dataset.kind === "cand" && start + i === st.sel);
  }
  fit_all();
}

// ------------------------------------------------------------ text box and cursor

// The textarea takes taps (to move the cursor) but its own text and caret are
// hidden; a copy laid out the same way is drawn under it. That copy shows the
// word being typed underlined and a cursor that does not blink.
const box = $("buffer");
const is_textarea = box?.tagName === "TEXTAREA" || box?.tagName === "INPUT";
let view = null, mark = null;
if (is_textarea) {
  box.readOnly = false; // Chrome hides the caret in a readonly box; beforeinput below blocks typing instead
  box.setAttribute("inputmode", "none"); // no phone keyboard: this IME is the keyboard
  box.addEventListener("beforeinput", (e) => e.preventDefault()); // no typing into it directly
  box.classList.add("buffer-input");
  view = document.createElement("div");
  view.className = "buffer-view";
  view.setAttribute("aria-hidden", "true");
  box.before(view);
  box.addEventListener("scroll", () => (view.scrollTop = box.scrollTop));
  mark = document.createElement("div");
  mark.className = "status-mark";
  box.after(mark);
}

function pending_text() {
  if (st.lang === "en" && st.en_buf) {
    const w = st.cands[st.sel] ?? st.cands[0];
    return w ? en_case(w) : st.en_buf;
  }
  if (st.lang === "zh" && zh_composing())
    return [...st.zh_done, st.zh_cur].map(zh_syllable_label).filter((s) => s).join(" ") || "…";
  return "";
}

function span(cls, text) {
  const el = document.createElement("span");
  el.className = cls;
  el.textContent = text;
  return el;
}

function draw_text() {
  const full = st.text + st.after;
  if (st.all_selected && !full) st.all_selected = false;
  if (st.all_selected) {
    if (!is_textarea) {
      box.innerText = full;
      return;
    }
    box.value = full;
    box.setSelectionRange(0, full.length);
    view.replaceChildren(span("selected", full), "\u200b");
    const caps = ["", "Aa", "AA"][st.caps];
    if (mark) mark.textContent = status_msg || (st.lang === "en" ? "EN" : "中") + (st.lang === "en" && caps ? " · " + caps : "");
    return;
  }
  const pending = pending_text();
  const caret = st.text.length + pending.length;
  if (!is_textarea) {
    box.innerText = st.text + pending + "|" + st.after; // a plain element can't show a caret
    return;
  }
  box.value = st.text + pending + st.after;
  box.setSelectionRange(caret, caret);
  // A multi-tap character not yet confirmed is shown like a word being typed.
  // (Punctuation can remove the space before it, so compare from the start.)
  let cut = st.text.length;
  if (st.tap) for (cut = 0; cut < st.tap.base.length && st.tap.base[cut] === st.text[cut]; cut++);
  const before = st.text.slice(0, cut), waiting = st.text.slice(cut) + pending;
  // A trailing newline needs something after it, or the last empty line has no height.
  view.replaceChildren(before, span("pending", waiting), span("caret", ""), st.after + "\u200b");
  const c = view.querySelector(".caret"), line = c.offsetHeight;
  if (c.offsetTop < box.scrollTop) box.scrollTop = c.offsetTop;
  else if (c.offsetTop + line > box.scrollTop + box.clientHeight) box.scrollTop = c.offsetTop + line - box.clientHeight;
  view.scrollTop = box.scrollTop;
  const caps = ["", "Aa", "AA"][st.caps];
  if (mark) mark.textContent = status_msg || (st.lang === "en" ? "EN" : "中") + (st.lang === "en" && caps ? " · " + caps : "");
}

// The user tapped somewhere in the text (or used arrow keys): move the cursor there.
function cursor_moved() {
  if (!is_textarea) return;
  const p = box.selectionStart;
  if (st.en_buf || zh_composing()) return draw_text(); // keep the cursor while a word is being typed
  const full = st.text + st.after;
  if (box.selectionStart !== box.selectionEnd) {
    if (full.length > 0 && box.selectionStart === 0 && box.selectionEnd === full.length && !st.all_selected) {
      st.all_selected = true;
      draw();
    }
    return;
  }
  const was_all = st.all_selected;
  st.all_selected = false;
  if (!was_all && p === st.text.length) return;
  st.just_done = false;
  st.text = full.slice(0, p);
  st.after = full.slice(p);
  st.tap = null;
  clear_filter_cache();
  refresh_cands();
  draw();
}

function draw() {
  record_history();
  draw_buttons();
  draw_text();
}

document.querySelectorAll(".btn").forEach((button) => {
  button.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the caret in the text box
  button.addEventListener("click", () => {
    const row = Number(button.id[0]), col = Number(button.id[1]);
    if (st.expanded) on_expanded(row * 5 + col);
    else if (row === 0) on_candidate(col);
    else on_key(button.id, layout()[row - 1][col]);
    draw();
  });
});

// Computer keyboard: each on-screen key is a block of 4 physical keys.
//   [12qw] [34er] [56ty] [78ui] [90op]
//   [aszx] [dfcv] [ghbn] [jkm,] [l;./]
// While a word is being typed (or the list is open), the arrow keys move the
// highlight through the candidates and Space takes the highlighted one.
// Otherwise the arrows move the text cursor and Space is the ␣ key.
// By key position (e.code), so it works with any keyboard layout or input method.
const KEYBOARD = {};
[
  ["10", "Digit1 Digit2 KeyQ KeyW"], ["11", "Digit3 Digit4 KeyE KeyR"], ["12", "Digit5 Digit6 KeyT KeyY"],
  ["13", "Digit7 Digit8 KeyU KeyI"], ["14", "Digit9 Digit0 KeyO KeyP"],
  ["20", "KeyA KeyS KeyZ KeyX"], ["21", "KeyD KeyF KeyC KeyV"], ["22", "KeyG KeyH KeyB KeyN"],
  ["23", "KeyJ KeyK KeyM Comma"], ["24", "KeyL Semicolon Period Slash"],
].forEach(([id, codes]) => codes.split(" ").forEach((c) => (KEYBOARD[c] = id)));

const ARROW = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -X_COLS, ArrowDown: X_COLS };

// Move the highlight by d; the list opens when it leaves the bar, and closes
// when it goes up out of the list's first row.
function move_sel(d) {
  const n = st.cands.length;
  if (st.expanded && d < 0 && st.sel + d < 0 && st.xpage === 0) {
    st.expanded = false;
    return;
  }
  st.sel = Math.max(0, Math.min(n - 1, st.sel + d));
  st.sel_moved = true;
  if (!st.expanded && st.sel >= per_page()) st.expanded = true;
  if (st.expanded) st.xpage = Math.floor(st.sel / X_PER);
}

// Arrows browse candidates while a word is being typed, while the list is
// open, right after a word is finished (the next-word suggestions), and
// before the first word of the text or of a line.
function composing() {
  return !!st.en_buf || (st.lang === "zh" && zh_composing());
}
function picking() {
  if (st.all_selected) return false;
  if (st.mode !== "main" || !st.cands.length) return false;
  // First word of the text or of a new line, at the end: no cursor to move anyway.
  const line_start = (st.text === "" || st.text.endsWith("\n")) && st.after === "";
  return st.expanded || composing() || st.just_done || line_start;
}

document.addEventListener("keydown", (e) => {
  if (phrase_modal && !phrase_modal.hidden) {
    if (e.key === "Escape") { e.preventDefault(); close_phrase_modal(); }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return; // leave Ctrl+C and the like alone
  if (st.mode === "common" && (e.code === "ArrowUp" || e.code === "ArrowDown")) {
    e.preventDefault();
    const pages = Math.max(1, Math.ceil(filtered_phrases().length / PHRASE_PER));
    st.phrase_page = Math.max(0, Math.min(pages - 1, st.phrase_page + (e.code === "ArrowUp" ? -1 : 1)));
    return draw();
  }
  if (st.mode === "tools" && (e.code === "ArrowUp" || e.code === "ArrowDown")) {
    e.preventDefault();
    const pages = Math.max(1, Math.ceil(tools_items().length / TOOLS_PER));
    st.tools_page = Math.max(0, Math.min(pages - 1, st.tools_page + (e.code === "ArrowUp" ? -1 : 1)));
    return draw();
  }
  if (st.mode === "tools" && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.code)) {
    e.preventDefault();
    move_cursor({ ArrowLeft: "left", ArrowRight: "right", Home: "home", End: "end" }[e.code]);
    return draw();
  }
  // Space takes a suggestion only once the arrows have picked one, so a
  // plain Space after a word still types a space.
  const space_picks = st.expanded || composing() || st.sel_moved;
  if ((e.code in ARROW || (e.code === "Space" && space_picks)) && picking()) {
    e.preventDefault();
    if (e.code === "Space") {
      if (e.repeat) return;
      commit(st.cands[st.sel]);
      refresh_cands();
    } else move_sel(ARROW[e.code]);
    st.tap = null;
    return draw();
  }
  if (e.code === "Space") { // the ␣ key of the current layout, if it has one
    e.preventDefault();
    const pos = [0, 1].flatMap((r) => [0, 1, 2, 3, 4].map((c) => [r, c])).find(([r, c]) => layout()[r][c].act === "space");
    if (pos && !e.repeat && !st.expanded) $("" + (pos[0] + 1) + pos[1]).click();
    return;
  }
  const id = KEYBOARD[e.code];
  if (!id) return;
  e.preventDefault();
  if (e.repeat) return; // holding a key would cycle multi-tap or delete too fast
  const el = $(id);
  el.classList.add("pressed"); // show which key was hit
  setTimeout(() => el.classList.remove("pressed"), 120);
  el.click();
});

if (is_textarea) {
  for (const ev of ["click", "keyup", "select"]) box.addEventListener(ev, cursor_moved);
  box.focus({ preventScroll: true });
}

addEventListener?.("resize", draw);
document.fonts?.ready.then(draw); // refit once web fonts have loaded

refresh_cands();
draw(); // module scripts run after the page is parsed
