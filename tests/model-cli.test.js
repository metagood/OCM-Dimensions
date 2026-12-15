const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'tools', 'model-cli.js');
const digest = data => createHash('sha256').update(data).digest('hex');
const pin = data => ({ size: data.length, sha256: digest(data) });

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocm-model-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

function pass(...args) {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function reject(pattern, ...args) {
  const result = run(...args);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, pattern);
  assert.equal(result.stdout, '');
}

function rewriteManifest(dir, edit) {
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(manifest);
  fs.writeFileSync(file, JSON.stringify(manifest));
}

test('npm entry point emits a compact reproducible receipt and verifies exact model bytes', t => {
  const dir = temp(t);
  const file = path.join(dir, 'weights with spaces.gguf');
  const receipt = path.join(dir, 'receipt.json');
  const bytes = Buffer.from([0, 255, 1, 2, 3, 13, 10]);
  fs.writeFileSync(file, bytes);
  const npmArgs = ['run', '--silent', 'model', '--', 'receipt', file, '--out', receipt];
  const options = { cwd: root, encoding: 'utf8', timeout: 10000 };
  const npmCli = process.env.npm_execpath;
  const viaNpm = npmCli?.endsWith('.js')
    ? spawnSync(process.execPath, [npmCli, ...npmArgs], options)
    : process.platform === 'win32'
      ? run('receipt', file, '--out', receipt)
      : spawnSync('npm', npmArgs, options);
  assert.ifError(viaNpm.error);
  assert.equal(viaNpm.status, 0, viaNpm.stderr);
  const expected = { protocol: 'ocm-dimensions/model-receipt/v1', artifact: pin(bytes) };
  assert.deepEqual(JSON.parse(viaNpm.stdout), expected);
  assert.deepEqual(pass('receipt', file), expected);
  assert.equal(viaNpm.stdout, fs.readFileSync(receipt, 'utf8'));
  assert.ok(Buffer.byteLength(viaNpm.stdout) < 150);
  assert.deepEqual(pass('verify', file, receipt), { verified: true, artifact: pin(bytes) });
  reject(/EEXIST/, 'receipt', file, '--out', receipt);
  fs.writeFileSync(file, Buffer.alloc(bytes.length));
  reject(/SHA-256 mismatch/, 'verify', file, receipt);
  fs.appendFileSync(file, 'x');
  reject(/byte count mismatch/, 'verify', file, receipt);
});

test('verify accepts the existing BitSOLvm recipe shape and only checks its local byte pin', t => {
  const dir = temp(t);
  const file = path.join(dir, 'local.gguf');
  const recipe = path.join(dir, 'recipe.json');
  const bytes = Buffer.from('synthetic example, not a loaded model');
  const record = {
    protocol: 'bitsolvm/model-recipe/v1',
    weights: 'off-chain',
    model: { repo: 'example/test', revision: 'f'.repeat(40), file: 'remote.gguf', ...pin(bytes), license: 'MIT' },
    runtime: { repo: 'example/runtime', tag: 'v1', commit: 'a'.repeat(40) }
  };
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(recipe, JSON.stringify(record));
  assert.deepEqual(pass('verify', file, recipe), { verified: true, artifact: pin(bytes) });
  record.weights = 'on-chain';
  fs.writeFileSync(recipe, JSON.stringify(record));
  reject(/Expected an OCM model receipt or a BitSOLvm off-chain model recipe/, 'verify', file, recipe);
});

test('large files remain receipt-able but must not enter the bounded packer', t => {
  const dir = temp(t);
  const file = path.join(dir, 'large.gguf');
  const output = path.join(dir, 'pack');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 16 * 1024 * 1024 + 1);
  reject(/byte limit/, 'pack', file, output);
  assert.ok(!fs.existsSync(output));
  assert.deepEqual(pass('receipt', file).artifact, pin(Buffer.alloc(16 * 1024 * 1024 + 1)));
});

test('auto gzip is smaller and restores exact bytes; neither route overwrites an existing destination', t => {
  const dir = temp(t);
  const file = path.join(dir, 'weights.safetensors');
  const output = path.join(dir, 'packed');
  const restored = path.join(dir, 'restored.safetensors');
  const receipt = path.join(dir, 'receipt.json');
  const bytes = Buffer.from('weights\n'.repeat(150000));
  fs.writeFileSync(file, bytes);
  pass('receipt', file, '--out', receipt);
  const summary = pass('pack', file, output);
  assert.equal(summary.codec, 'gzip');
  assert.ok(summary.packedBytes < bytes.length);
  const repeat = path.join(dir, 'packed-twice');
  pass('pack', file, repeat);
  assert.deepEqual(fs.readFileSync(path.join(output, 'manifest.json')),
    fs.readFileSync(path.join(repeat, 'manifest.json')));
  reject(/EEXIST/, 'pack', file, output);
  assert.deepEqual(pass('unpack', output, restored, '--receipt', receipt),
    { restored: true, artifact: pin(bytes), checkedTrustedPin: true });
  assert.deepEqual(fs.readFileSync(restored), bytes);
  reject(/EEXIST/, 'unpack', output, restored);
  assert.deepEqual(fs.readFileSync(restored), bytes);
});

test('uncompressible input stays binary, and every chunk size and hash is bound to its order', t => {
  const dir = temp(t);
  const file = path.join(dir, 'weights.bin');
  const output = path.join(dir, 'packed');
  const restored = path.join(dir, 'restored.bin');
  const bytes = Buffer.concat(Array.from({ length: 1300 }, (_, i) =>
    createHash('sha256').update(String(i)).digest()));
  fs.writeFileSync(file, bytes);
  const summary = pass('pack', file, output, '--chunk-bytes', '16384');
  assert.deepEqual(summary, { codec: 'none', bytes: bytes.length, packedBytes: bytes.length, chunks: 3 });
  assert.equal(pass('unpack', output, restored).checkedTrustedPin, false);
  assert.deepEqual(fs.readFileSync(restored), bytes);
  const first = path.join(output, 'chunk-0000.bin');
  const second = path.join(output, 'chunk-0001.bin');
  fs.writeFileSync(first, fs.readFileSync(second));
  const failed = path.join(dir, 'corrupt.bin');
  reject(/chunk-0000.bin SHA-256 mismatch/, 'unpack', output, failed);
  assert.ok(!fs.existsSync(failed));
});

test('unpack rejects inconsistent payload pins, untrusted bytes, decompression beyond the cap, and symlinked chunks', t => {
  const dir = temp(t);
  const file = path.join(dir, 'weights.bin');
  const output = path.join(dir, 'packed');
  const failed = path.join(dir, 'no.bin');
  const receipt = path.join(dir, 'receipt.json');
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 1));
  pass('receipt', file, '--out', receipt);
  pass('pack', file, output);
  rewriteManifest(output, manifest => { manifest.artifact.sha256 = 'a'.repeat(64); });
  reject(/Trusted model pin SHA-256 mismatch/, 'unpack', output, failed, '--receipt', receipt);
  rewriteManifest(output, manifest => { manifest.packed.sha256 = 'b'.repeat(64); });
  reject(/Packed payload SHA-256 mismatch/, 'unpack', output, failed);
  const oversized = path.join(dir, 'oversized');
  pass('pack', file, oversized);
  rewriteManifest(oversized, manifest => { manifest.artifact.size = manifest.packed.size + 1; });
  reject(/(Buffer larger|output length)/i, 'unpack', oversized, failed);
  assert.ok(!fs.existsSync(failed));

  if (process.platform !== 'win32') {
    const chunk = path.join(oversized, 'chunk-0000.bin');
    const moved = path.join(dir, 'moved.bin');
    fs.renameSync(chunk, moved);
    fs.symlinkSync(moved, chunk);
    reject(/Expected a regular package file/, 'unpack', oversized, failed);
  }
});

test('invalid sizes and commands fail closed', t => {
  const dir = temp(t);
  const file = path.join(dir, 'weights.bin');
  const output = path.join(dir, 'packed');
  fs.writeFileSync(file, 'hi');
  reject(/Chunk bytes must/, 'pack', file, output, '--chunk-bytes', '10');
  reject(/Codec must/, 'pack', file, output, '--codec', 'brotli');
  reject(/Unexpected option/, 'receipt', file, '--codec', 'none');
  assert.ok(!fs.existsSync(output));
});

