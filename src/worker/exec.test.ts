// Finding `glab`, `git` and `claude`, and the environment they run in. The platform is injected, so
// the Windows rules (`.exe`, no `.cmd`, one `Path` key) are checked on any OS.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { setLang } from '../shared/i18n.ts'
import { childEnv, CommandError, extraPathDirs, resolveBinary } from './exec.ts'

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
