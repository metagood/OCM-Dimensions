# Model artifacts with OCM Dimensions

Use this offline Node.js 18+ CLI for GGUF, safetensors, ONNX, or any other local file.
It treats the input as opaque bytes: it never loads model weights or runs inference.
The existing HTML, p5.js, Three.js, and browser tools are unchanged.

## Pin a large model without copying its weights

```bash
npm run --silent model -- receipt ./model.gguf --out ./model.receipt.json
npm run --silent model -- verify ./model.gguf ./model.receipt.json
```

The compact JSON receipt records the original file's size in bytes and SHA-256.
No path, weights, or download URL is included. Without `--out`, JSON is written
only to stdout. Both operations stream the file, so memory use does not scale with
its size. For a sharded model, make and verify one receipt per shard.

The verify command can also check local bytes against the size and SHA-256 in an
existing [BitSOLvm off-chain model recipe](https://github.com/Solizardking/bitSOLvm/blob/main/web/api/v1/mainnet-recipe.json).
Use a recipe or receipt whose source and exact bytes you trust. A matching hash
proves byte identity against that pin, not authorship, model behavior, or that
anything is on Bitcoin. Checking a BitSOLvm pin does not validate the recipe's
origin, runtime, license, or remote availability.

## Pack a small model or adapter

```bash
npm run --silent model -- receipt ./small-adapter.safetensors --out ./adapter.receipt.json
npm run --silent model -- pack ./small-adapter.safetensors ./adapter-pack
npm run --silent model -- unpack ./adapter-pack ./restored.safetensors --receipt ./adapter.receipt.json
```

- Packing caps input at **16 MiB** and writes a new directory. It tries lossless
  gzip and keeps it only when smaller; use `--codec none` to skip the trial.
  Quantized GGUF may shrink little or not at all. Gzip does not quantize weights.
- The default raw chunk size is **64 KiB**. Set `--chunk-bytes` to an integer
  from 16,384 to 262,144. Smaller chunks create more files. The summary reports
  payload bytes before and after compression, excluding JSON and any chain fees.
- `manifest.json` pins the original and packed sizes and SHA-256 digests, codec,
  chunk size and ordered chunk pins. Parts are named `chunk-0000.bin`,
  `chunk-0001.bin`, and so on. Unpack checks every chunk, the packed stream
  and the restored bytes, and caps decompression before writing the output.
- Keep the trusted receipt separate from the pack and pass it with
  `--receipt`. Without it, restore checks self-consistency only. A pack
  manifest is not a signature, and an independent receipt can prevent a
  substituted manifest and chunks from passing together.
- Existing output paths are never overwritten. If packing is interrupted, use
  a new output directory for the retry.

The OCM receipt and pack are **local transport formats**, not BitSOLvm model IDs
or ordinal manifests. For BitSOLvm's native ordered Ordinal content preparation
use the [BitSOLvm offline packer](https://github.com/Solizardking/bitSOLvm#offline-chunk-preparation).
Large models should use an externally hosted file and trusted pins; publishing a
recipe does not publish the weights. This CLI never downloads, uploads,
inscribes, signs, broadcasts, or creates attestations. Do not distribute model
bytes unless the license allows it.

Run focused tests with `npm run test:model`. All commands also work as
`node tools/model-cli.js <command>`.

