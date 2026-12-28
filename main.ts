// Sandbox entrypoint for predicted-crypto-week-02 (program/v1, Node 22,
// standard library only). The sandbox runs offline with no secrets; its only
// job is to copy the bind receipt PREDICTED.json to the output directory.
// Live trading runs on the entrant's own infrastructure via node/bot.mjs.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const here = dirname(fileURLToPath(import.meta.url));

// Prefer the sandbox mount; fall back to the repository checkout so the same
// entrypoint also works when run locally.
const candidates = [join(botDir, 'PREDICTED.json'), join(here, 'PREDICTED.json'), join(process.cwd(), 'PREDICTED.json')];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error(`PREDICTED.json not found in any of: ${candidates.join(', ')}`);
  process.exit(1);
}

try {
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(source, join(outputDir, 'PREDICTED.json'));
} catch (err) {
  // Local fallback when /output is not writable outside the sandbox.
  const localOut = join(here, 'output');
  try {
    mkdirSync(localOut, { recursive: true });
    copyFileSync(source, join(localOut, 'PREDICTED.json'));
    console.error(`wrote ${join(localOut, 'PREDICTED.json')} (primary output failed: ${(err as Error).message})`);
  } catch {
    console.error(`PREDICTED.json could not be copied: ${(err as Error).message}`);
    process.exit(1);
  }
}
