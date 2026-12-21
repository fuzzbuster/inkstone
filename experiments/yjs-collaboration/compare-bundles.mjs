import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const [baselineDir, candidateDir] = process.argv.slice(2)
assert(baselineDir && candidateDir, 'Pass the baseline and candidate dist directories')

async function sizeOf(file) {
  const bytes = await readFile(file)
  return { minified: bytes.length, gzip: gzipSync(bytes).length }
}

async function measure(dist) {
  const assets = join(dist, 'client/assets')
  const files = (await readdir(assets)).filter((name) => name.endsWith('.js'))
  const client = { minified: 0, gzip: 0 }
  for (const name of files) {
    const size = await sizeOf(join(assets, name))
    client.minified += size.minified
    client.gzip += size.gzip
  }
  const probeName = files.find((name) => name.startsWith('CollaborationProbe-'))
  return {
    worker: await sizeOf(join(dist, 'inkstone/index.js')),
    client,
    ...(probeName ? { probe: await sizeOf(join(assets, probeName)) } : {}),
  }
}

const [baseline, candidate] = await Promise.all([measure(baselineDir), measure(candidateDir)])
console.log(JSON.stringify({ baseline, candidate }, null, 2))
