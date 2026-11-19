import { mkdir, readFile, writeFile, link, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

// Prisma may emulate an empty-update upsert with a read followed by insert.
// A competing process can insert the same row between those two statements.
export async function upsertOrReadExact(model, args) {
  try { return await model.upsert(args) }
  catch (error) {
    if (error?.code !== 'P2002') throw error
    const existing = await model.findUnique({ where: args.where })
    // A conflict on a different unique field (for example another user's email)
    // is not evidence that the requested identity was initialized successfully.
    if (!existing) throw error
    return existing
  }
}

export async function readOrCreateDataWorkspace(path, dataWorkspaceId) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const folder = dirname(path)
  await mkdir(folder, { recursive: true })
  const temporary = join(folder, `.data-workspace-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify({ dataWorkspaceId }), { flag: 'wx' })
    // Linking a fully written sibling creates the destination atomically and
    // never replaces another process's immutable workspace binding.
    await link(temporary, path).catch(error => { if (error.code !== 'EEXIST') throw error })
    return JSON.parse(await readFile(path, 'utf8'))
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}
