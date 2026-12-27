// Sandbox entrypoint for predicted-stocks-week-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// Live trading runs on your own infrastructure using starter/node/bot.mjs or starter/python/main.py;
// this sandbox runs with no network and env_secrets: false.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SOURCE = join(BOT_DIR, 'PREDICTED.json');

// Fail loudly on a malformed bind receipt instead of copying a broken file
// into /output, where the grader would only report a missing prediction.
let handle = '';
try {
  const parsed = JSON.parse(readFileSync(SOURCE, 'utf8'));
  handle = typeof parsed?.handle === 'string' ? parsed.handle : '';
  const signature = parsed?.receipt?.signature;
  if (!handle || typeof signature !== 'string' || signature.length === 0) {
    console.error('PREDICTED.json is missing its handle or receipt signature');
    process.exit(1);
  }
} catch (err) {
  console.error(`PREDICTED.json could not be read from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(SOURCE, join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
console.log(`PREDICTED.json for ${handle} copied to ${OUTPUT_DIR}`);
