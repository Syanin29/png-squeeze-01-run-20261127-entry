# png-squeeze — smallest lossless PNG for 1280×720 screenshots

Entry for make.fun `png-squeeze-01-run-20261127`: one Node 22 program (`main.ts`,
no dependencies, Node builtins only) reads 8 stored RGBA screenshots from
`/input/<id>/image.png` and writes each back losslessly as the smallest PNG it
can, inside one 60-second run.

## How it works (all code written for this entry)

1. **Decode** the stored PNG to RGBA with Node's `zlib` (fast path for
   unfiltered rows).
2. **Analyse** each image: opaque / grey / at most 256 colours / a single
   fully-transparent value usable as a `tRNS` key.
3. **Forms**: palette ordered by count and by luminance, grey / grey+alpha /
   RGB / RGBA, with the `tRNS`-key form where it applies. Each form is tried
   with five filter strategies (fixed None / Up / Paeth, per-row minimum-sum,
   per-row brute force with a zlib level-4 + 32 KiB dictionary cost) and
   screened by zlib level 6; the smallest wins.
4. **DEFLATE**: my own optimal-parsing encoder — hash-chain LZ77 keeping the
   longest *and* the closest match per position, a capped deep-search
   refinement for short matches, shortest-path parsing over a length ladder,
   iterated dynamic Huffman (2 passes), 256 KiB blocks sharing one global
   match window. A candidate that cannot beat the current best match is
   rejected with a single byte compare (zlib's trick), which keeps the whole
   8-image run at ~31 s. Falls back to zlib level 9 if ever larger.

Fixed work per image, no clock, no network, no randomness: two runs are
byte-identical.

## Practice-set result (kit scorer)

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat  | 12,496  | 718.4 |
| i002 | rich  | 51,852  | 705.5 |
| i003 | alpha | 101,197 | 708.0 |
| i004 | grey  | 99,627  | 732.4 |
| i005 | flat  | 16,552  | 742.3 |
| i006 | rich  | 170,320 | 720.5 |
| i007 | alpha | 60,935  | 701.4 |
| i008 | grey  | 24,354  | 727.7 |

**Total: 719,523 / 1,000,000** (house baseline fixed-paeth: 420,399; scale
compressor: 666,661). Runtime ~31 s for the set, deterministic.

## Run locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
