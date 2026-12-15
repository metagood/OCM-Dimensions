#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const { constants, promises: fs } = require('node:fs');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');

const RECEIPT = 'ocm-dimensions/model-receipt/v1';
const PACK = 'ocm-dimensions/model-pack/v1';
const BITSOL_RECIPE = 'bitsolvm/model-recipe/v1';
const MAX_PACK = 16 * 1024 * 1024;
const MIN_CHUNK = 16 * 1024;
const DEFAULT_CHUNK = 64 * 1024;
const MAX_CHUNK = 256 * 1024;
const MAX_JSON = 256 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

const USAGE = `Usage: npm run --silent model -- <command>
  receipt <file> [--out <receipt.json>]
  verify <file> <receipt-or-bitsol-recipe.json>
  pack <file> <new-directory> [--chunk-bytes <16384..262144>] [--codec <auto|none>]
  unpack <pack-directory> <new-output-file> [--receipt <trusted-receipt-or-recipe.json>]

receipt/verify stream local files. pack/unpack handle 1 byte to 16 MiB.
No uploads, inference, wallet operations, or inscriptions.`;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function uint(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function jsonLine(value) {
  return JSON.stringify(value) + '\n';
}

function hash(data) {
  return createHash('sha256').update(data).digest('hex');
}

function artifact(bytes) {
  return { size: bytes.length, sha256: hash(bytes) };
}

function validateArtifact(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  requireThat(
    value && uint(value.size, min, max) &&
    typeof value.sha256 === 'string' && SHA256.test(value.sha256),
    `Invalid ${label} size or SHA-256`
  );
}

function matchArtifact(observed, expected, label) {
  requireThat(observed.size === expected.size, `${label} byte count mismatch`);
  requireThat(observed.sha256 === expected.sha256, `${label} SHA-256 mismatch`);
}

async function readFile(file, body, allowSymlinks = true) {
  // NONBLOCK avoids hanging on a FIFO before fstat can reject it.
  const modes = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) |
    (allowSymlinks ? 0 : (constants.O_NOFOLLOW ?? 0));
  if (!allowSymlinks) requireThat((await fs.lstat(file)).isFile(), 'Expected a regular package file');
  const handle = await fs.open(file, modes);
  try {
    const info = await handle.stat();
    requireThat(info.isFile(), 'Expected a regular file');
    return await body(handle, info.size);
  } finally {
    await handle.close();
  }
}

async function digestFile(file, expectedSize) {
  return readFile(file, async (handle, initialSize) => {
    requireThat(uint(initialSize, 0, Number.MAX_SAFE_INTEGER), 'File size is out of range');
    if (expectedSize !== undefined) requireThat(initialSize === expectedSize, 'Model byte count mismatch');
    const digest = createHash('sha256');
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length;
      requireThat(size <= initialSize, 'File size changed while hashing');
      digest.update(chunk);
    }
    requireThat(size === initialSize, 'File size changed while hashing');
    return { size, sha256: digest.digest('hex') };
  });
}

async function readBounded(file, maxBytes, { exact, allowSymlinks } = {}) {
  return readFile(file, async (handle, size) => {
    requireThat(uint(size, 0, maxBytes), `File exceeds ${maxBytes} byte limit; for large models use receipt`);
    if (exact !== undefined) requireThat(size === exact, 'Chunk byte count mismatch');
    // Read one byte past the original size to catch an append without unbounded allocation.
    const bytes = Buffer.alloc(size + 1);
    let cursor = 0;
    while (cursor < bytes.length) {
      const { bytesRead } = await handle.read(bytes, cursor, bytes.length - cursor, cursor);
      if (!bytesRead) break;
      cursor += bytesRead;
    }
    requireThat(cursor === size, 'File size changed while reading');
    return bytes.subarray(0, size);
  }, allowSymlinks);
}

async function readJson(file, allowSymlinks = true) {
  const bytes = await readBounded(file, MAX_JSON, { allowSymlinks });
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Invalid JSON');
  }
}

async function trustedPin(file) {
  const data = await readJson(file);
  if (data?.protocol === RECEIPT) {
    validateArtifact(data.artifact, 'receipt');
    return data.artifact;
  }
  if (data?.protocol === BITSOL_RECIPE && data.weights === 'off-chain') {
    validateArtifact(data.model, 'BitSOLvm recipe model');
    // Verify only the local bytes against the recipe's pin, not the remote or its other claims.
    return data.model;
  }
  throw new Error('Expected an OCM model receipt or a BitSOLvm off-chain model recipe');
}

function chunkName(index) {
  return 'chunk-' + String(index).padStart(4, '0') + '.bin';
}

function restoreBytes(packed, manifest) {
  matchArtifact(artifact(packed), manifest.packed, 'Packed payload');
  const plain = manifest.codec === 'gzip'
    ? gunzipSync(packed, { maxOutputLength: manifest.artifact.size })
    : packed;
  matchArtifact(artifact(plain), manifest.artifact, 'Restored model');
  return plain;
}

function validateManifest(manifest) {
  requireThat(manifest?.protocol === PACK, 'Unexpected model pack protocol');
  validateArtifact(manifest.artifact, 'model', 1, MAX_PACK);
  validateArtifact(manifest.packed, 'packed payload', 1, MAX_PACK);
  requireThat(manifest.codec === 'none' || manifest.codec === 'gzip', 'Unsupported pack codec');
  requireThat(
    manifest.codec === 'gzip'
      ? manifest.packed.size < manifest.artifact.size
      : manifest.packed.size === manifest.artifact.size,
    'Inconsistent codec and byte counts'
  );
  requireThat(uint(manifest.chunkBytes, MIN_CHUNK, MAX_CHUNK), 'Invalid pack chunk size');
  const length = Math.ceil(manifest.packed.size / manifest.chunkBytes);
  requireThat(Array.isArray(manifest.chunks) && manifest.chunks.length === length, 'Invalid chunk count');
  manifest.chunks.forEach((chunk, index) => {
    validateArtifact(chunk, 'chunk', 1, MAX_CHUNK);
    const size = Math.min(manifest.chunkBytes, manifest.packed.size - index * manifest.chunkBytes);
    requireThat(chunk.size === size, `Invalid size for ${chunkName(index)}`);
  });
}

async function pack(file, outDir, chunkBytes, codec) {
  const original = await readBounded(file, MAX_PACK);
  requireThat(original.length > 0, 'Cannot pack an empty model file');
  const compressed = codec === 'auto' ? gzipSync(original, { level: 9 }) : original;
  const useGzip = compressed.length < original.length;
  const packed = useGzip ? compressed : original;
  const chunks = [];
  for (let offset = 0; offset < packed.length; offset += chunkBytes) {
    chunks.push(packed.subarray(offset, offset + chunkBytes));
  }
  const manifest = {
    protocol: PACK,
    artifact: artifact(original),
    codec: useGzip ? 'gzip' : 'none',
    packed: artifact(packed),
    chunkBytes,
    chunks: chunks.map(artifact)
  };
  validateManifest(manifest);
  restoreBytes(packed, manifest);
  await fs.mkdir(outDir);
  for (const [index, chunk] of chunks.entries()) {
    await fs.writeFile(path.join(outDir, chunkName(index)), chunk, { flag: 'wx' });
  }
  // Manifest is the completion marker: it is written only after all chunks.
  await fs.writeFile(path.join(outDir, 'manifest.json'), jsonLine(manifest), { flag: 'wx' });
  return { codec: manifest.codec, bytes: original.length, packedBytes: packed.length, chunks: chunks.length };
}

async function unpack(packDir, output, trustedReceipt) {
  requireThat((await fs.lstat(packDir)).isDirectory(), 'Expected a regular pack directory');
  const manifest = await readJson(path.join(packDir, 'manifest.json'), false);
  validateManifest(manifest);
  if (trustedReceipt !== undefined) {
    matchArtifact(manifest.artifact, await trustedPin(trustedReceipt), 'Trusted model pin');
  }
  const packed = Buffer.alloc(manifest.packed.size);
  for (const [index, expected] of manifest.chunks.entries()) {
    const name = chunkName(index);
    const bytes = await readBounded(path.join(packDir, name), expected.size, {
      exact: expected.size, allowSymlinks: false
    });
    matchArtifact(artifact(bytes), expected, name);
    bytes.copy(packed, index * manifest.chunkBytes);
  }
  const restored = restoreBytes(packed, manifest);
  await fs.writeFile(output, restored, { flag: 'wx' });
  return { restored: true, artifact: manifest.artifact, checkedTrustedPin: trustedReceipt !== undefined };
}

const COMMANDS = {
  receipt: [1, ['--out']],
  verify: [2, []],
  pack: [2, ['--chunk-bytes', '--codec']],
  unpack: [2, ['--receipt']]
};

function parseArgs(args) {
  const [command, ...rest] = args;
  requireThat(Object.hasOwn(COMMANDS, command), 'Unknown model command. Use --help');
  const [count, allowed] = COMMANDS[command];
  const options = {};
  const files = [];
  let literal = false;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!literal && token === '--') {
      literal = true;
    } else if (!literal && token.startsWith('--')) {
      requireThat(allowed.includes(token) && !(token in options), `Unexpected option: ${token}`);
      const value = rest[++i];
      requireThat(value && !value.startsWith('--'), `Missing value for ${token}`);
      options[token] = value;
    } else {
      files.push(token);
    }
  }
  requireThat(files.length === count, 'Wrong number of positional arguments. Use --help');
  return { command, files, options };
}

async function main(args) {
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    console.log(USAGE);
    return;
  }
  const { command, files: [first, second], options } = parseArgs(args);
  let result;
  if (command === 'receipt') {
    result = { protocol: RECEIPT, artifact: await digestFile(first) };
    if (options['--out']) await fs.writeFile(options['--out'], jsonLine(result), { flag: 'wx' });
  } else if (command === 'verify') {
    const expected = await trustedPin(second);
    const observed = await digestFile(first, expected.size);
    matchArtifact(observed, expected, 'Model');
    result = { verified: true, artifact: observed };
  } else if (command === 'pack') {
    const flag = options['--chunk-bytes'];
    const chunkBytes = flag === undefined ? DEFAULT_CHUNK : Number(flag);
    requireThat(
      (flag === undefined || /^\d+$/.test(flag)) && uint(chunkBytes, MIN_CHUNK, MAX_CHUNK),
      `Chunk bytes must be an integer from ${MIN_CHUNK} to ${MAX_CHUNK}`
    );
    const codec = options['--codec'] ?? 'auto';
    requireThat(codec === 'auto' || codec === 'none', 'Codec must be auto or none');
    result = await pack(first, second, chunkBytes, codec);
  } else {
    result = await unpack(first, second, options['--receipt']);
  }
  process.stdout.write(jsonLine(result));
}

main(process.argv.slice(2)).catch((error) => {
  console.error('model: ' + error.message);
  process.exitCode = 1;
});
