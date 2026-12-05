#!/usr/bin/env node
// Prints the SHA-256 hash of an API key, for the PRIORITY_KEY_HASHES secret.
// The key is read from stdin (or typed hidden at the prompt) and is never printed.
//   node scripts/key-hash.mjs            # paste the key, press Enter
//   pbpaste | node scripts/key-hash.mjs  # from the clipboard
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

async function readKey() {
  if (!process.stdin.isTTY) {
    let s = '';
    for await (const chunk of process.stdin) s += chunk;
    return s.trim();
  }
  process.stderr.write('Paste the API key (hidden), then press Enter: ');
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  rl._writeToOutput = () => {}; // don't echo what is typed
  return new Promise((resolve) => rl.question('', (k) => { rl.close(); process.stderr.write('\n'); resolve(k.trim()); }));
}

const key = await readKey();
if (!/^ova_[A-Za-z0-9_-]{43}$/.test(key)) {
  console.error('That does not look like an ova_ API key.');
  process.exit(1);
}
console.log(createHash('sha256').update(key).digest('hex'));
