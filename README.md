# Fastest Top-10 Word Frequency

[![Competition](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636.svg)](https://make.fun/competitions/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)
[![Rank](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636/wasu-tenan/word-frequency-v3-dec15/rank.svg)](https://make.fun/competitions/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)
[![Reward](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636/wasu-tenan/word-frequency-v3-dec15/reward.svg)](https://make.fun/competitions/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)

A single-pass, zero-per-word-allocation counter for the ten most frequent
words in a text, written for Node.js 22 (`main.ts`, standard library only).

How it works:

- One pass over the raw input bytes. Words are runs of bytes above 96 (the
  alphabet is `a`-`z` plus whitespace), scanned with an unrolled loop for
  the first twelve letters.
- While scanning, each word accumulates a base-32 key (exact in a double up
  to ten letters, so it uniquely identifies the word) and a shift-add hash.
  Words of four to ten letters are counted in an open-addressing table keyed
  by that integer key: a repeat costs one float comparison, no string is
  ever built.
- Words of one to three letters use direct counters indexed by their key.
- Words over ten letters use a side table keyed by hash and length, verified
  byte-for-byte with `Buffer.compare`, so equal-hash word pairs can never
  merge.
- The answer is selected by finding the tenth-highest count, then taking the
  lexicographically smallest words tied at that count, comparing a
  precomputed base-32 fraction per distinct word instead of decoding.

Measured in-process on the kit practice input (1.37 MB): about 9.5 ms per
run locally, versus about 51 ms for a regex-split plus `Map` counter and
about 13 ms for a byte-offset hash table with per-repeat byte comparison.
All kit examples reproduce byte-exactly, and the counter was fuzz-checked
against a naive `Map` counter (ties at tenth place, long shared-prefix
words, mixed whitespace, empty input, counts past 131,000, and tens of
thousands of distinct words forcing table growth).
