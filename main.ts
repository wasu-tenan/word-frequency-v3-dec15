// Fastest top-10 word frequency.
//
// Design (chosen by measuring variants in-process on the kit practice input
// and on synthetic many-distinct / tie-heavy / short-word / long-word texts):
// a single pass over the raw bytes with zero per-word allocation.
//
// - Words are runs of bytes > 96: the input alphabet is a-z plus whitespace
//   (space, tab, LF, CR, all < 97), so one comparison classifies a byte.
// - While scanning a word we accumulate two things per byte: a base-32 key
//   (sentinel 1, then key = key*32 + letter, letter in 1..26) and a
//   shift-add hash h = h*33 ^ byte. The key is exact in a double for words
//   up to 10 letters (under 2^51) and uniquely identifies the word, so
//   counting a repeat is one float comparison in an open-addressing table:
//   no string is ever built for a short word.
// - Words of 1-3 letters bypass the table: their keys are under 65536, so a
//   direct counter array indexed by key handles them (a large share of
//   occurrences in prose-like and short-word texts).
// - Words over 10 letters go to a side table keyed by (hash, length) and are
//   verified byte-for-byte with Buffer.compare before counting, so hash
//   collisions (including the crafted equal-hash pairs) can never merge
//   two different words; they only cost an extra probe.
// - The word scan is unrolled for the first 12 letters, which measured
//   clearly faster than a plain inner loop; longer words fall into a loop.
// - For the answer we first find the 10th-highest count T, then collect
//   words above T plus the lexicographically smallest words tied at T.
//   Lexicographic order of a short word equals the order of key / 32^len
//   (the word read as a base-32 fraction), precomputed per distinct word at
//   insert time, so tie selection needs no decoding except when a long
//   word's first ten letters tie exactly, where we compare strings.

const fs = require('node:fs');

const POW32 = [
  1, 32, 1024, 32768, 1048576, 33554432, 1073741824, 34359738368,
  1099511627776, 35184372088832, 1125899906842624,
];

function decodeKey(key) {
  const digits = [];
  while (key >= 32) {
    digits.push(key % 32);
    key = Math.floor(key / 32);
  }
  let word = '';
  for (let i = digits.length - 1; i >= 0; i--) {
    word += String.fromCharCode(96 + digits[i]);
  }
  return word;
}

function solve(b) {
  const n = b.length;

  // Main table for words of 4-10 letters, sized from the input length and
  // grown (rehashing from the keys) if distinct words exceed 3/4 load.
  let slots = 16384;
  while (slots < n / 10 && slots < 262144) slots *= 2;
  let mask = slots - 1;
  let keys = new Float64Array(slots);
  let counts = new Int32Array(slots);
  let fracs = new Float64Array(slots);
  let occ = new Int32Array(slots); // occupied slot indices, for extraction
  let occLen = 0;
  let used = 0;

  // Direct counters for 1-3 letter words, indexed by their key.
  const direct = new Int32Array(65536);
  const touched = new Int32Array(18432);
  let touchedLen = 0;

  // Side table for words over 10 letters: (hash, offset, length, count),
  // verified with Buffer.compare against the first-seen occurrence.
  let lSlots = 8192;
  let lMask = lSlots - 1;
  let lHash = new Int32Array(lSlots);
  let lOff = new Int32Array(lSlots);
  let lLen = new Int32Array(lSlots);
  let lCnt = new Int32Array(lSlots);
  let lFrac = new Float64Array(lSlots);
  let lOcc = new Int32Array(lSlots);
  let lOccLen = 0;
  let lUsed = 0;

  function growMain() {
    const newSlots = slots * 2;
    const newMask = newSlots - 1;
    const newKeys = new Float64Array(newSlots);
    const newCounts = new Int32Array(newSlots);
    const newFracs = new Float64Array(newSlots);
    const newOcc = new Int32Array(newSlots);
    for (let t = 0; t < occLen; t++) {
      const oldSlot = occ[t];
      const key = keys[oldSlot];
      // Replay the hash from the key's digits (last letter first out).
      const digits = [];
      let rest = key;
      while (rest >= 32) {
        digits.push(rest % 32);
        rest = Math.floor(rest / 32);
      }
      let h = 5381;
      for (let k = digits.length - 1; k >= 0; k--) {
        h = ((h << 5) + h) ^ (digits[k] + 96);
      }
      let s = (h ^ (h >>> 16)) & newMask;
      while (newKeys[s] !== 0) s = (s + 1) & newMask;
      newKeys[s] = key;
      newCounts[s] = counts[oldSlot];
      newFracs[s] = fracs[oldSlot];
      newOcc[t] = s;
    }
    slots = newSlots;
    mask = newMask;
    keys = newKeys;
    counts = newCounts;
    fracs = newFracs;
    occ = newOcc;
  }

  function growLong() {
    const newSlots = lSlots * 2;
    const newMask = newSlots - 1;
    const newHash = new Int32Array(newSlots);
    const newOff = new Int32Array(newSlots);
    const newLen = new Int32Array(newSlots);
    const newCnt = new Int32Array(newSlots);
    const newFrac = new Float64Array(newSlots);
    const newOcc = new Int32Array(newSlots);
    for (let t = 0; t < lOccLen; t++) {
      const oldSlot = lOcc[t];
      let s = ((lHash[oldSlot] ^ (lHash[oldSlot] >>> 16)) ^ lLen[oldSlot]) & newMask;
      while (newCnt[s] !== 0) s = (s + 1) & newMask;
      newHash[s] = lHash[oldSlot];
      newOff[s] = lOff[oldSlot];
      newLen[s] = lLen[oldSlot];
      newCnt[s] = lCnt[oldSlot];
      newFrac[s] = lFrac[oldSlot];
      newOcc[t] = s;
    }
    lSlots = newSlots;
    lMask = newMask;
    lHash = newHash;
    lOff = newOff;
    lLen = newLen;
    lCnt = newCnt;
    lFrac = newFrac;
    lOcc = newOcc;
  }

  let i = 0;
  let c;
  while (i < n) {
    while (i < n && b[i] < 97) i++;
    if (i >= n) break;
    const start = i;
    let key = 1;
    let h = 5381;
    c = b[i++]; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
    if (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c;
      while (i < n && (c = b[i]) > 96) { i++; key = key * 32 + (c - 96); h = ((h << 5) + h) ^ c; }
    }}}}}}}}}}}
    const len = i - start;

    if (len <= 3) {
      if (direct[key] === 0) touched[touchedLen++] = key;
      direct[key]++;
    } else if (len <= 10) {
      let s = (h ^ (h >>> 16)) & mask;
      while (keys[s] !== 0 && keys[s] !== key) s = (s + 1) & mask;
      if (keys[s] === 0) {
        if (used * 4 >= slots * 3) {
          growMain();
          s = (h ^ (h >>> 16)) & mask;
          while (keys[s] !== 0 && keys[s] !== key) s = (s + 1) & mask;
        }
        keys[s] = key;
        fracs[s] = key / POW32[len] - 1; // drop the sentinel
        occ[occLen++] = s;
        used++;
      }
      counts[s]++;
    } else {
      let s = ((h ^ (h >>> 16)) ^ len) & lMask;
      for (;;) {
        if (lCnt[s] === 0) {
          if (lUsed * 4 >= lSlots * 3) {
            growLong();
            s = ((h ^ (h >>> 16)) ^ len) & lMask;
            continue;
          }
          lHash[s] = h;
          lOff[s] = start;
          lLen[s] = len;
          lCnt[s] = 1;
          // Lexicographic fraction of the first ten letters.
          let f = 0;
          let p = 1 / 32;
          for (let k = 0; k < 10; k++) {
            f += (b[start + k] - 96) * p;
            p /= 32;
          }
          lFrac[s] = f;
          lOcc[lOccLen++] = s;
          lUsed++;
          break;
        }
        if (
          lHash[s] === h &&
          lLen[s] === len &&
          b.compare(b, lOff[s], lOff[s] + len, start, start + len) === 0
        ) {
          lCnt[s]++;
          break;
        }
        s = (s + 1) & lMask;
      }
    }
  }

  const distinct = used + touchedLen + lUsed;
  if (distinct === 0) return '';

  // The ten highest counts, descending; the last is the tie threshold.
  const topCounts = [];
  const noteCount = (count) => {
    if (topCounts.length === 10 && count <= topCounts[9]) return;
    let j = topCounts.length;
    while (j > 0 && topCounts[j - 1] < count) j--;
    topCounts.splice(j, 0, count);
    if (topCounts.length > 10) topCounts.pop();
  };
  for (let t = 0; t < occLen; t++) noteCount(counts[occ[t]]);
  for (let t = 0; t < touchedLen; t++) noteCount(direct[touched[t]]);
  for (let t = 0; t < lOccLen; t++) noteCount(lCnt[lOcc[t]]);
  const threshold = distinct <= 10 ? 0 : topCounts[9];

  // Words above the threshold are in; among words tied at it, keep the ten
  // lexicographically smallest (only the first few are finally needed).
  const definite = []; // [count, keyOrWord]
  const selFrac = [];
  const selKey = []; // key for short words, -1 for long words
  const selWord = []; // word string for long words, null for short
  const wordOf = (key, word) => (word !== null ? word : decodeKey(key));
  const consider = (count, frac, key, word) => {
    if (count > threshold) {
      definite.push([count, word !== null ? word : key]);
      return;
    }
    if (count < threshold) return;
    if (selFrac.length === 10) {
      if (frac > selFrac[9]) return;
      if (frac === selFrac[9] && wordOf(key, word) >= wordOf(selKey[9], selWord[9])) return;
    }
    let j = selFrac.length;
    while (
      j > 0 &&
      (frac < selFrac[j - 1] ||
        (frac === selFrac[j - 1] && wordOf(key, word) < wordOf(selKey[j - 1], selWord[j - 1])))
    ) {
      j--;
    }
    selFrac.splice(j, 0, frac);
    selKey.splice(j, 0, key);
    selWord.splice(j, 0, word);
    if (selFrac.length > 10) {
      selFrac.pop();
      selKey.pop();
      selWord.pop();
    }
  };
  for (let t = 0; t < occLen; t++) {
    const s = occ[t];
    consider(counts[s], fracs[s], keys[s], null);
  }
  for (let t = 0; t < touchedLen; t++) {
    const key = touched[t];
    const len = key < 64 ? 1 : key < 2048 ? 2 : 3;
    consider(direct[key], key / POW32[len] - 1, key, null);
  }
  for (let t = 0; t < lOccLen; t++) {
    const s = lOcc[t];
    // Only build the string if this word can matter for the answer.
    if (lCnt[s] >= threshold) {
      consider(lCnt[s], lFrac[s], -1, b.toString('latin1', lOff[s], lOff[s] + lLen[s]));
    }
  }

  const need = Math.min(10, distinct) - definite.length;
  const answer = definite.map(([count, kw]) => [
    count,
    typeof kw === 'string' ? kw : decodeKey(kw),
  ]);
  for (let t = 0; t < need; t++) {
    answer.push([threshold, wordOf(selKey[t], selWord[t])]);
  }
  answer.sort((x, y) => y[0] - x[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0));
  return answer.map(([count, word]) => word + ' ' + count).join('\n') + '\n';
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const inputName = fs.readdirSync(inputDir).find((name) => name.endsWith('.in'));
const input = fs.readFileSync(inputDir + '/' + inputName);
const outputName = inputName.slice(0, -3) + '.out';
fs.writeFileSync(outputDir + '/' + outputName, solve(input));
