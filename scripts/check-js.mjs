import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';

for (const f of ['public/index.html', 'public/paiement-test.html']) {
  const s = fs.readFileSync(f, 'utf8');
  const scripts = [...s.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const out = path.join(tmpdir(), `pump-challenge-${path.basename(f)}.js`);
  fs.writeFileSync(out, scripts.join('\n;\n'));
  try {
    execFileSync(process.execPath, ['--check', out], { stdio: 'inherit' });
    console.log(f, 'JS OK');
  } catch {
    console.log(f, 'JS FAIL');
  }
  const ids = [...s.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const dup = [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))];
  console.log(`  ids: ${ids.length}, duplicates: ${dup.length ? dup.join(', ') : 'none'}`);
}
