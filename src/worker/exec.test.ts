// Finding `glab`, `git` and `claude`, and the environment they run in. The platform is injected, so
// the Windows rules (`.exe`, no `.cmd`, one `Path` key) are checked on any OS.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { setLang } from '../shared/i18n.ts'
import { childEnv, CommandError, extraPathDirs, findVendoredExe, rememberMisses, resolveBinary } from './exec.ts'

const code = (expected: string) => (error: unknown) => error instanceof CommandError && error.code === expected

/** Folders `a` and `b`, with the given files in them. */
function folders(files: string[]) {
  const a = path.join(tmpdir(), 'mrr-fake-a')
  const b = path.join(tmpdir(), 'mrr-fake-b')
  const have = new Set(files.map((f) => path.join(f.startsWith('a/') ? a : b, f.slice(2))))
  return { dirs: [a, b], isFile: async (file: string) => have.has(file), a, b }
}

test('on Windows glab, git and claude are found as .exe (then .com) in each folder of PATH', async () => {
  const { dirs, isFile, a, b } = folders(['b/glab.exe', 'a/git.com', 'b/git.exe'])
  const env = { platform: 'win32', dirs, isFile }
  assert.equal(await resolveBinary('glab', null, env), path.join(b, 'glab.exe'))
  assert.equal(await resolveBinary('git', null, env), path.join(a, 'git.com'), 'the first folder wins')
  assert.equal(await resolveBinary('glab.exe', null, env), path.join(b, 'glab.exe'), 'a name that has the extension is not doubled')
})

test('an extensionless file is not a Windows program; on other systems the bare name is the one looked up', async () => {
  setLang('en')
  const win = folders(['a/glab'])
  await assert.rejects(resolveBinary('glab', null, { platform: 'win32', dirs: win.dirs, isFile: win.isFile }), code('unavailable'))
  const posix = folders(['a/glab', 'b/glab.exe'])
  assert.equal(await resolveBinary('glab', null, { platform: 'linux', dirs: posix.dirs, isFile: posix.isFile }), path.join(posix.a, 'glab'))
  const onlyExe = folders(['b/glab.exe'])
  await assert.rejects(resolveBinary('glab', null, { platform: 'darwin', dirs: onlyExe.dirs, isFile: onlyExe.isFile }), /was not found on PATH/)
})

test('a .cmd or .bat install is never run: the message asks for the real executable in the settings', async () => {
  setLang('en')
  for (const script of ['glab.cmd', 'glab.bat']) {
    const { dirs, isFile, b } = folders([`b/${script}`])
    await assert.rejects(
      resolveBinary('glab', null, { platform: 'win32', dirs, isFile }),
      (e: unknown) => code('unavailable')(e) && (e as Error).message.includes(path.join(b, script)) && /glab\.exe/.test((e as Error).message) && /settings/.test((e as Error).message)
    )
  }
  // An .exe in a later folder still wins over a script in an earlier one.
  const mixed = folders(['a/glab.cmd', 'b/glab.exe'])
  assert.equal(await resolveBinary('glab', null, { platform: 'win32', dirs: mixed.dirs, isFile: mixed.isFile }), path.join(mixed.b, 'glab.exe'))
  // The setting may name the script too, and gets the same answer.
  const custom = path.join(tmpdir(), 'mrr-tools', 'glab.cmd')
  await assert.rejects(resolveBinary('glab', custom, { platform: 'win32', dirs: [], isFile: async (f) => f === custom }), /cannot run/)
})

test('the path setting wins; on Windows it may leave out the extension, and a wrong one says so', async () => {
  setLang('en')
  const tools = path.join(tmpdir(), 'mrr-tools')
  const real = path.join(tools, 'glab.exe')
  const env = { platform: 'win32', dirs: [], isFile: async (f: string) => f === real }
  assert.equal(await resolveBinary('glab', real, env), real)
  assert.equal(await resolveBinary('glab', path.join(tools, 'glab'), env), real)
  await assert.rejects(resolveBinary('glab', path.join(tools, 'nope'), env), (e: unknown) => code('unavailable')(e) && /not found at/.test((e as Error).message))
})

test('a folder named like the program is not the program, and a real file is (Windows rules, real files)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mrr-exec-'))
  try {
    const first = path.join(root, 'first')
    const second = path.join(root, 'second')
    await mkdir(path.join(first, 'glab.exe'), { recursive: true })
    await mkdir(second, { recursive: true })
    await writeFile(path.join(second, 'glab.exe'), 'MZ', 'utf8')
    assert.equal(await resolveBinary('glab', null, { platform: 'win32', dirs: [first, second] }), path.join(second, 'glab.exe'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('on Windows the child gets one PATH key (whatever its case) and the usual install folders after the user\'s own', () => {
  const user = ['C:\\Tools', 'C:\\Other'].join(path.delimiter)
  const base = path.join(tmpdir(), 'mrr-appdata')
  const programs = path.join(tmpdir(), 'mrr-programs')
  const env = childEnv('win32', { Path: user, path: 'D:\\Dup', HOME: 'x', LOCALAPPDATA: base, ProgramFiles: programs })
  const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')
  assert.deepEqual(keys, ['PATH'])
  const dirs = (env.PATH ?? '').split(path.delimiter)
  assert.deepEqual(dirs.slice(0, 3), ['C:\\Tools', 'C:\\Other', 'D:\\Dup'])
  for (const extra of [path.join(base, 'Microsoft', 'WinGet', 'Links'), path.join(programs, 'Git', 'cmd'), path.join(programs, 'glab')]) {
    assert.ok(dirs.indexOf(extra) > 2, extra)
  }
  assert.equal(env.HOME, 'x')
  assert.equal(env.GLAB_NO_PROMPT, '1')
  assert.equal(env.GLAB_CHECK_UPDATE, 'false')
  assert.ok(!dirs.some((d) => d === '/usr/bin' || d === '/opt/homebrew/bin'), 'no POSIX folders on Windows')
})

test('off Windows PATH stays one key with the user\'s folders first, and Path is left alone', () => {
  const env = childEnv('linux', { PATH: ['/a', '/b'].join(path.delimiter), Path: 'unrelated' })
  const dirs = (env.PATH ?? '').split(path.delimiter)
  assert.deepEqual(dirs.slice(0, 2), ['/a', '/b'])
  assert.ok(dirs.includes('/usr/bin'))
  assert.equal(env.Path, 'unrelated')
  assert.equal(extraPathDirs('win32', {}).filter((d) => d.startsWith('/')).length, 0)
})

// ---------------------------------------------------------------------------------------------
// `.cmd` shims of JS-installed tools (Volta, npm, pnpm): the real `.exe` sits deep inside the package

const PKG = ['tools', 'image', 'packages']

/** Creates empty files (and the folders above them) under `root`; `parts` are joined with the OS separator. */
async function touch(root: string, ...files: string[][]) {
  for (const parts of files) {
    const file = path.join(root, ...parts)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, 'MZ', 'utf8')
  }
}

async function withTree(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'mrr-vendor-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const CODEX = ['@openai', 'codex', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin']
const OPENCODE = ['opencode-ai', 'node_modules', 'opencode-ai']

test('the real codex.exe is found inside a Volta package image, never a sibling program or another CPU', async () => {
  await withTree(async (root) => {
    const volta = path.join(root, 'Volta')
    const packages = path.join(volta, ...PKG)
    const arm = [...CODEX.slice(0, 7), 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin']
    await touch(
      packages,
      [...arm, 'codex.exe'],
      [...CODEX, 'codex-code-mode-host.exe'],
      [...CODEX, 'codex-command-runner.exe'],
      [...CODEX, 'codex.exe']
    )
    const env = { VOLTA_HOME: volta }
    assert.equal(await findVendoredExe('codex', { platform: 'win32', env }), path.join(packages, ...CODEX, 'codex.exe'))
    assert.equal(await findVendoredExe('codex-command', { platform: 'win32', env }), null, 'the exact file name only')
  })
})

test('for opencode the plain x64 build beats the launcher stub, the baseline build and ARM', async () => {
  await withTree(async (root) => {
    const packages = path.join(root, 'Local', 'Volta', ...PKG)
    const nested = (folder: string) => [...OPENCODE, 'node_modules', folder, 'bin', 'opencode.exe']
    await touch(packages, [...OPENCODE, 'bin', 'opencode.exe'], nested('opencode-windows-x64-baseline'), nested('opencode-windows-arm64'))
    const env = { LOCALAPPDATA: path.join(root, 'Local') }
    assert.equal(await findVendoredExe('opencode', { platform: 'win32', env }), path.join(packages, ...OPENCODE, 'bin', 'opencode.exe'), 'only the stub is acceptable: no baseline, no ARM')
    await touch(packages, nested('opencode-windows-x64'))
    assert.equal(await findVendoredExe('opencode', { platform: 'win32', env }), path.join(packages, ...nested('opencode-windows-x64')))
  })
})

test('only baseline or ARM builds are not good enough', async () => {
  await withTree(async (root) => {
    const packages = path.join(root, ...PKG)
    await touch(packages, [...OPENCODE, 'node_modules', 'opencode-windows-x64-baseline', 'bin', 'opencode.exe'], ['tool-arm64', 'bin', 'tool.exe'], ['tool', 'aarch64', 'tool.exe'])
    assert.equal(await findVendoredExe('opencode', { platform: 'win32', env: { VOLTA_HOME: root } }), null)
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env: { VOLTA_HOME: root } }), null)
  })
})

test('npm and pnpm roots are searched too; .bin is skipped; a better rank wins, then the earlier root', async () => {
  await withTree(async (root) => {
    const appdata = path.join(root, 'Roaming')
    const local = path.join(root, 'Local')
    const env = { APPDATA: appdata, LOCALAPPDATA: local }
    const npm = path.join(appdata, 'npm', 'node_modules')
    const pnpm = path.join(local, 'pnpm')
    await touch(npm, ['.bin', 'tool.exe'])
    await touch(pnpm, ['store', 'v11', 'links', 'tool-win32-x64', 'tool.exe'])
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env }), null, '.bin holds shims, not programs; pnpm\'s store is a cache, not an install')
    const store = ['global', '5', 'node_modules', '.pnpm', 'tool-win32-x64@1', 'node_modules', 'tool-win32-x64', 'bin', 'tool.exe']
    await touch(pnpm, store)
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env }), path.join(pnpm, ...store))
    await touch(npm, ['tool', 'bin', 'tool.exe'])
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env }), path.join(pnpm, ...store), 'no arch in the npm name: the pnpm win32-x64 build ranks higher')
    await touch(npm, ['tool-win32-x64', 'tool.exe'])
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env }), path.join(npm, 'tool-win32-x64', 'tool.exe'), 'same rank: the earlier root')
  })
})

test('the search is bounded: depth, folders visited, links not followed, nothing off Windows', async () => {
  await withTree(async (root) => {
    const packages = path.join(root, ...PKG)
    const env = { VOLTA_HOME: root }
    await touch(packages, ['a', 'b', 'c', 'tool.exe'])
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env, maxDepth: 3 }), path.join(packages, 'a', 'b', 'c', 'tool.exe'))
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env, maxDepth: 2 }), null, 'one level too deep')
    assert.equal(await findVendoredExe('tool', { platform: 'linux', env }), null)
    assert.equal(await findVendoredExe('tool', { platform: 'win32', env: {} }), null, 'no root known')

    const wide = path.join(root, 'wide')
    for (let i = 0; i < 6; i++) await touch(path.join(wide, ...PKG), [`d${i}`, i === 5 ? 'late.exe' : 'x.txt'])
    assert.equal(await findVendoredExe('late', { platform: 'win32', env: { VOLTA_HOME: wide }, maxDirs: 4 }), null, 'stops after maxDirs folders')
    assert.ok(await findVendoredExe('late', { platform: 'win32', env: { VOLTA_HOME: wide }, maxDirs: 50 }))

    const outside = path.join(root, 'outside')
    await touch(outside, ['linked.exe'])
    try {
      await symlink(outside, path.join(packages, 'link'), 'junction')
    } catch {
      return // no link rights here: the rest of the check does not apply
    }
    assert.equal(await findVendoredExe('linked', { platform: 'win32', env }), null, 'a link is not followed')
  })
})

test('a .cmd shim on PATH is traced to the real .exe only when no .exe is on PATH, and a setting is never traced', async () => {
  setLang('en')
  const real = path.join(tmpdir(), 'mrr-vendored', 'codex.exe')
  const asked: string[] = []
  const search = async (name: string) => (asked.push(name), real)
  const shim = folders(['a/codex.cmd'])
  assert.equal(await resolveBinary('codex', null, { platform: 'win32', dirs: shim.dirs, isFile: shim.isFile, search }), real)
  assert.deepEqual(asked, ['codex'])
  const exe = folders(['a/codex.cmd', 'b/codex.exe'])
  assert.equal(await resolveBinary('codex', null, { platform: 'win32', dirs: exe.dirs, isFile: exe.isFile, search }), path.join(exe.b, 'codex.exe'))
  assert.equal(asked.length, 1, 'an .exe on PATH needs no search')
  const none = folders([])
  await assert.rejects(resolveBinary('codex', null, { platform: 'win32', dirs: none.dirs, isFile: none.isFile, search }), /was not found on PATH/)
  assert.equal(asked.length, 1, 'nothing on PATH, no shim: nothing to trace')
  // Nothing found under the roots: the clear message about the script stays.
  await assert.rejects(
    resolveBinary('codex', null, { platform: 'win32', dirs: shim.dirs, isFile: shim.isFile, search: async () => null }),
    (e: unknown) => code('unavailable')(e) && (e as Error).message.includes(path.join(shim.a, 'codex.cmd')) && /codex\.exe/.test((e as Error).message)
  )
  const custom = path.join(tmpdir(), 'mrr-tools', 'codex.cmd')
  await assert.rejects(resolveBinary('codex', custom, { platform: 'win32', dirs: [], isFile: async (f) => f === custom, search }), /cannot run/)
  assert.equal(asked.length, 1, 'a configured path is taken as it is')
})

test('a search that found nothing is not repeated for a few minutes, a hit is never remembered as a miss', async () => {
  let clock = 1_000
  const asked: string[] = []
  const answers: Record<string, string | null> = { codex: null, opencode: 'C:\\x\\opencode.exe' }
  const search = rememberMisses(async (name) => (asked.push(name), answers[name] ?? null), 60_000, () => clock)
  assert.equal(await search('codex'), null)
  assert.equal(await search('codex'), null)
  assert.deepEqual(asked, ['codex'], 'the second ask is answered from the miss')
  assert.equal(await search('opencode'), 'C:\\x\\opencode.exe')
  assert.equal(await search('opencode'), 'C:\\x\\opencode.exe')
  assert.deepEqual(asked, ['codex', 'opencode', 'opencode'], 'hits are searched again (resolveBinary caches them)')
  clock += 60_001
  answers.codex = 'C:\\x\\codex.exe'
  assert.equal(await search('codex'), 'C:\\x\\codex.exe', 'after the wait it looks again, and finds what was installed meanwhile')
})
