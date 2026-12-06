import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const profileDir = process.argv[2] || '/app/dsh-web/profiles/web';
const imageVersion = process.env.IMAGE_VERSION || '0.1.0';
const vcsRef = process.env.VCS_REF || 'unknown';

const hash = createHash('sha256');
hash.update(`${imageVersion}\0${vcsRef}\0`);

async function hashTree(dir) {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await hashTree(fullPath);
    } else if (entry.isFile()) {
      hash.update(`${relative(profileDir, fullPath)}\0`);
      hash.update(await readFile(fullPath));
      hash.update('\0');
    }
  }
}

for (const manifest of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
  const fullPath = join(profileDir, manifest);
  hash.update(`${manifest}\0`);
  hash.update(await readFile(fullPath));
  hash.update('\0');
}

await hashTree(join(profileDir, 'local-plugins'));

const buildId = `${imageVersion}-${hash.digest('hex').slice(0, 16)}`;
await writeFile(join(profileDir, '.image-build-id'), `${buildId}\n`, 'utf8');
console.log(`Stamped DSH web profile image build ID: ${buildId}`);
