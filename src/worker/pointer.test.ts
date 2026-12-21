// The pointer files the editor opens: written inside the workspace, never through a link.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { setLang } from '../shared/i18n.ts'
import { POINTER_DIR } from '../shared/keys.ts'
import { CommandError } from './exec.ts'
import { writeBatchPointer, writePointer } from './pointer.ts'

const REF = { host: 'gitlab.example.com', path: 'acme/web' }
const noRun = async () => ({ stdout: '', stderr: '' })

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mrr-pointer-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Makes a link, or answers false where the platform (or the user) may not (Windows without developer mode). */
async function link(target: string, at: string): Promise<boolean> {
  try {
    await symlink(target, at, 'dir')
    return true
  } catch (error) {
    if ((error as { code?: string }).code === 'EPERM' || (error as { code?: string }).code === 'EACCES') return false
    throw error
  }
}

test('a pointer file is written inside the workspace folder', () =>
  withTemp(async (dir) => {
    const out = await writePointer({ run: noRun, git: null, workspacePath: dir, ref: REF, number: 7 })
    assert.equal(out.relPath, `${POINTER_DIR}/gitlab.example.com__acme__web__mr-7.mr-review.json`)
    assert.equal(JSON.parse(await readFile(out.absPath, 'utf8')).number, 7)
    const batch = await writeBatchPointer({ run: noRun, git: null, workspacePath: dir, id: 'g1', mrs: [] })
    assert.ok(batch.absPath.startsWith(path.join(dir, POINTER_DIR)))
  }))

test('a pointer folder that is a link is refused, and nothing is written through it', () =>
  withTemp(async (dir) => {
    setLang('en')
    const elsewhere = path.join(dir, 'elsewhere')
    const workspace = path.join(dir, 'workspace')
    await mkdir(elsewhere, { recursive: true })
    await mkdir(workspace, { recursive: true })
    if (!(await link(elsewhere, path.join(workspace, POINTER_DIR)))) return // no symlink rights here
    const refused = (e: unknown) => e instanceof CommandError && e.code === 'not_permitted' && /is a link/.test(e.message)
    await assert.rejects(writePointer({ run: noRun, git: null, workspacePath: workspace, ref: REF, number: 7 }), refused)
    await assert.rejects(writeBatchPointer({ run: noRun, git: null, workspacePath: workspace, id: 'g1', mrs: [] }), refused)
    await assert.rejects(readFile(path.join(elsewhere, 'gitlab.example.com__acme__web__mr-7.mr-review.json'), 'utf8'))
  }))

test('a pointer file that is a link is refused too', () =>
  withTemp(async (dir) => {
    setLang('en')
    const real = path.join(dir, 'real')
    await mkdir(path.join(dir, POINTER_DIR), { recursive: true })
    await mkdir(real, { recursive: true })
    await writeFile(path.join(real, 'x.txt'), 'keep', 'utf8')
    const name = 'gitlab.example.com__acme__web__mr-7.mr-review.json'
    if (!(await link(real, path.join(dir, POINTER_DIR, name)))) return
    await assert.rejects(writePointer({ run: noRun, git: null, workspacePath: dir, ref: REF, number: 7 }), /is a link/)
    assert.equal(await readFile(path.join(real, 'x.txt'), 'utf8'), 'keep')
  }))
