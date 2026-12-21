// Attached images on disk (private, one folder per message, swept after a day) and the prompt
// sections that point each agent at them.
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { imageFileName, saveImages, sweepUploads, unsafeRoot, uploadParts, uploadsRoot, UPLOAD_MAX_AGE_MS, UPLOADS_DIR } from './uploads.ts'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]).toString('base64')

test('image file names are numbered, safe and carry their type extension', () => {
  assert.equal(imageFileName(0, 'Screen Shot 2026-12-20 at 10.15.32.png', 'image/png'), '1-Screen_Shot_2026-12-20_at_10.15.32.png')
  assert.equal(imageFileName(1, '../../etc/x.gif', 'image/jpeg'), '2-x.jpg')
  assert.equal(imageFileName(2, '.hidden', 'image/webp'), '3-hidden.webp')
  assert.equal(imageFileName(3, '???.png', 'image/png'), '4-image.png')
  assert.ok(uploadsRoot('/tmp').endsWith(path.join('/tmp', UPLOADS_DIR)))
})

test('images are saved in a new private folder per message, with their exact bytes', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'prr-up-'))
  try {
    const root = path.join(base, UPLOADS_DIR)
    const saved = await saveImages([{ kind: 'image', path: 'shot.png', mime: 'image/png', data: PNG }, { kind: 'image', path: 'shot.png', mime: 'image/png', data: PNG }], root)
    assert.equal(path.dirname(saved.dir), root)
    assert.deepEqual(saved.names, ['shot.png', 'shot.png'])
    assert.deepEqual(saved.paths.map((p) => path.basename(p)), ['1-shot.png', '2-shot.png'], 'same names never overwrite')
    assert.equal(((await (readFile as unknown as (p: string) => Promise<{ toString(e: string): string }>)(saved.paths[0])).toString('base64')), PNG)
    if (process.platform !== 'win32') {
      assert.equal(((await stat(saved.dir)) as unknown as { mode: number }).mode & 0o777, 0o700)
    }
    const again = await saveImages([{ kind: 'image', path: 'b.png', mime: 'image/png', data: PNG }], root)
    assert.notEqual(again.dir, saved.dir)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('the sweep removes message folders older than a day and keeps newer ones', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'prr-up-'))
  try {
    const root = path.join(base, UPLOADS_DIR)
    const fresh = await saveImages([{ kind: 'image', path: 'a.png', mime: 'image/png', data: PNG }], root)
    // A folder made in 2001 (the name starts with when it was made).
    await mkdir(path.join(root, '1000000000000-old'))
    assert.equal(await sweepUploads(root), 1)
    assert.deepEqual(await readdir(root), [path.basename(fresh.dir)])
    assert.equal(await sweepUploads(root, UPLOAD_MAX_AGE_MS, Date.now() + UPLOAD_MAX_AGE_MS + 1000), 1)
    assert.deepEqual(await readdir(root), [])
    assert.equal(await sweepUploads(path.join(base, 'missing')), 0, 'no folder yet: nothing to do')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('text files go into the prompt fenced; images are listed by path with how to open them', () => {
  const images = { dir: '/t/1', paths: ['/t/1/1-a.png', '/t/1/2-b.png'], names: ['a.png', 'b.png'] }
  const claude = uploadParts([{ kind: 'text', path: 'build.log', code: 'ERROR x' }], images, 'claude').join('\n')
  assert.ok(claude.includes('## File the user attached: `build.log`'))
  assert.ok(claude.includes('```\nERROR x\n```'))
  assert.ok(claude.includes('- `a.png`: /t/1/1-a.png'))
  assert.ok(claude.includes('Read tool'))
  assert.ok(uploadParts([], images, 'codex').join('\n').includes('attached to this message'))
  assert.ok(uploadParts([], images, 'agy').join('\n').includes('read_file'))
  assert.ok(uploadParts([], images, 'opencode').join('\n').includes('attached to this message'))
  assert.ok(uploadParts([], { ...images, paths: ['/t/1/1-a.png'], names: ['a.png'] }, 'devin').join('\n').includes('## Image the user attached'))
  const ts = uploadParts([{ kind: 'text', path: 'a.ts', code: 'const a = 1 // ```' }], null, 'claude')
  assert.equal(ts[1], '````ts', 'a longer fence when the content has one')
  const big = uploadParts([{ kind: 'text', path: 'a.log', code: 'x'.repeat(100_000) }, { kind: 'text', path: 'b.log', code: 'y'.repeat(100_000) }], null, 'claude').join('\n')
  assert.ok(big.includes('_(Left out: the attached files are too long together.)_'))
  assert.deepEqual(uploadParts([], null, 'claude'), [])
})

test('the uploads root must be a real folder of this user that others cannot enter', () => {
  const info = (over: Partial<{ link: boolean; dir: boolean; uid: number; mode: number }> = {}) => ({
    isSymbolicLink: () => over.link ?? false,
    isDirectory: () => over.dir ?? true,
    uid: over.uid ?? 501,
    mode: over.mode ?? 0o40700
  })
  assert.equal(unsafeRoot(info(), 501, 'darwin'), false)
  assert.equal(unsafeRoot(info({ link: true }), 501, 'darwin'), true, 'a link')
  assert.equal(unsafeRoot(info({ dir: false }), 501, 'darwin'), true, 'not a folder')
  assert.equal(unsafeRoot(info({ uid: 0 }), 501, 'darwin'), true, 'someone else owns it')
  assert.equal(unsafeRoot(info({ mode: 0o40755 }), 501, 'linux'), true, 'others can enter it')
  assert.equal(unsafeRoot(info({ mode: 0o40770 }), 501, 'linux'), true)
  // Windows temp folders are per user and have no unix mode: only a link counts.
  assert.equal(unsafeRoot(info({ uid: 0, mode: 0o40777 }), undefined, 'win32'), false)
  assert.equal(unsafeRoot(info({ link: true }), undefined, 'win32'), true)
})

test('images are not saved into an existing root that is open to others, and the sweep leaves it alone', async () => {
  if (process.platform === 'win32') return // no unix modes to set
  const base = await mkdtemp(path.join(tmpdir(), 'prr-up-'))
  try {
    const root = path.join(base, UPLOADS_DIR)
    await mkdir(root, { mode: 0o755 })
    await chmod(root, 0o755)
    await mkdir(path.join(root, '1000000000000-old'))
    await assert.rejects(saveImages([{ kind: 'image', path: 'a.png', mime: 'image/png', data: PNG }], root), /not private to you/)
    assert.equal(await sweepUploads(root), 0, 'nothing inside it is removed')
    assert.deepEqual(await readdir(root), ['1000000000000-old'])
    await chmod(root, 0o700)
    assert.equal(await sweepUploads(root), 1)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('a link in place of the uploads root is refused', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'prr-up-'))
  try {
    const elsewhere = path.join(base, 'elsewhere')
    await mkdir(elsewhere)
    const root = path.join(base, UPLOADS_DIR)
    try {
      await symlink(elsewhere, root, 'dir')
    } catch (error) {
      if ((error as { code?: string }).code === 'EPERM') return // no symlink rights here
      throw error
    }
    await assert.rejects(saveImages([{ kind: 'image', path: 'a.png', mime: 'image/png', data: PNG }], root), /not private to you/)
    assert.deepEqual(await readdir(elsewhere), [])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
