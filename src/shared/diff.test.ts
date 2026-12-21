import { assert, test } from 'orca/testing'
import { emptyDiffKey, emptyFileNote, findLine, isOutdated, lineCounts, parseDiff, parsePatch, sizeText, statusLetter, unquotePath } from './diff.ts'

const DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,4 +1,5 @@ export function main() {',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  '+const c = 4',
  ' ',
  ' console.log(a, b)',
  '@@ -10,2 +11,2 @@',
  ' x',
  '-y',
  '\\ No newline at end of file',
  '+y2',
  '\\ No newline at end of file',
  'diff --git a/docs/new file.md b/docs/new file.md',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/docs/new file.md',
  '@@ -0,0 +1,2 @@',
  '+# Title',
  '+--- not a header, an added line',
  'diff --git a/old.txt b/old.txt',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/lib/a.js b/lib/b.js',
  'similarity index 90%',
  'rename from lib/a.js',
  'rename to lib/b.js',
  'index 5555555..6666666 100644',
  '--- a/lib/a.js',
  '+++ b/lib/b.js',
  '@@ -3,3 +3,3 @@',
  ' one',
  '--- two',
  '+++ two',
  ' three',
  'diff --git a/img.png b/img.png',
  'index 7777777..8888888 100644',
  'Binary files a/img.png and b/img.png differ',
  ''
].join('\n')

test('splits a multi-file diff and numbers every line', () => {
  const files = parseDiff(DIFF)
  assert.deepEqual(
    files.map((f) => [f.path, f.status, f.additions, f.deletions, f.binary]),
    [
      ['src/app.ts', 'modified', 3, 2, false],
      ['docs/new file.md', 'added', 2, 0, false],
      ['old.txt', 'deleted', 0, 1, false],
      ['lib/b.js', 'renamed', 1, 1, false],
      ['img.png', 'modified', 0, 0, true]
    ]
  )
  const app = files[0]
  assert.equal(app.hunks.length, 2)
  assert.equal(app.hunks[0].section, 'export function main() {')
  assert.deepEqual(
    app.hunks[0].lines.map((l) => [l.type, l.oldLine, l.newLine, l.text]),
    [
      ['context', 1, 1, 'const a = 1'],
      ['del', 2, null, 'const b = 2'],
      ['add', null, 2, 'const b = 3'],
      ['add', null, 3, 'const c = 4'],
      ['context', 3, 4, ''],
      ['context', 4, 5, 'console.log(a, b)']
    ]
  )
  const second = app.hunks[1].lines
  assert.deepEqual(second.map((l) => [l.type, l.oldLine, l.newLine]), [
    ['context', 10, 11],
    ['del', 11, null],
    ['add', null, 12]
  ])
  assert.equal(second[1].noNewline, true)
  assert.equal(second[2].noNewline, true)
})

test('keeps hunk content that looks like file headers', () => {
  const files = parseDiff(DIFF)
  const added = files[1]
  assert.deepEqual(added.hunks[0].lines.map((l) => l.text), ['# Title', '--- not a header, an added line'])
  const renamed = files[3]
  assert.equal(renamed.oldPath, 'lib/a.js')
  assert.equal(renamed.similarity, 90)
  assert.deepEqual(renamed.hunks[0].lines.map((l) => [l.type, l.text]), [
    ['context', 'one'],
    ['del', '-- two'],
    ['add', '++ two'],
    ['context', 'three']
  ])
})

test('a file patch parses back to the same hunks', () => {
  for (const file of parseDiff(DIFF)) {
    const again = parsePatch(file.patch)
    assert.deepEqual(again.hunks, file.hunks)
    assert.equal(again.additions, file.additions)
    assert.equal(again.deletions, file.deletions)
  }
})

test('deleted files keep their path and binary files have no hunks', () => {
  const files = parseDiff(DIFF)
  assert.equal(files[2].path, 'old.txt')
  assert.deepEqual(files[2].hunks[0].lines[0], { type: 'del', oldLine: 1, newLine: null, text: 'bye' })
  assert.equal(files[4].hunks.length, 0)
  assert.equal(statusLetter('renamed'), 'R')
  assert.equal(statusLetter('added'), 'A')
})

test('reads quoted paths and CRLF diffs', () => {
  assert.equal(unquotePath('"a/f\\303\\266o.txt"'), 'a/föo.txt')
  const crlf = 'diff --git "a/f\\303\\266o.txt" "b/f\\303\\266o.txt"\r\n--- "a/f\\303\\266o.txt"\r\n+++ "b/f\\303\\266o.txt"\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n'
  const [file] = parseDiff(crlf)
  assert.equal(file.path, 'föo.txt')
  assert.deepEqual(file.hunks[0].lines.map((l) => l.text), ['a', 'b'])
})

test('an empty diff has no files', () => {
  assert.deepEqual(parseDiff(''), [])
  assert.deepEqual(parsePatch('').hunks, [])
})

test('a thread is outdated only when its line is not inside a current hunk', () => {
  const files = parseDiff(DIFF)
  // src/app.ts: new lines 1-5 and 11-12 are in hunks; old lines 1-4 and 10-11 as well.
  assert.equal(isOutdated(files, { path: 'src/app.ts', side: 'RIGHT', line: 2 }), false)
  assert.equal(isOutdated(files, { path: 'src/app.ts', side: 'LEFT', line: 2 }), false)
  assert.equal(isOutdated(files, { path: 'src/app.ts', side: 'RIGHT', line: 7 }), true, 'between the hunks')
  assert.equal(isOutdated(files, { path: 'src/app.ts', side: 'RIGHT', line: 99 }), true)
  // A deleted line has no head-side number, an added line no base-side one.
  assert.equal(findLine(files[0].hunks, 'LEFT', 2)?.type, 'del')
  assert.equal(findLine(files[0].hunks, 'RIGHT', 2)?.type, 'add')
  assert.equal(findLine(files[0].hunks, 'RIGHT', 3)?.type, 'add')
  assert.equal(findLine(files[0].hunks, 'LEFT', 5), null)
  // The file is gone from the diff, or the thread has no line at all.
  assert.equal(isOutdated(files, { path: 'src/removed.ts', side: 'RIGHT', line: 1 }), true)
  assert.equal(isOutdated(files, { path: 'src/app.ts', side: 'RIGHT', line: null }), true)
  // A renamed file still answers to its old path.
  assert.equal(isOutdated(files, { path: 'lib/a.js', side: 'LEFT', line: 3 }), false)
})

test('a file with no hunks says why: cut off by GitLab, renamed untouched, or really empty', () => {
  assert.deepEqual(emptyFileNote({ status: 'modified', truncated: true }), { key: 'dv.truncated', openOnGitLab: true })
  assert.deepEqual(emptyFileNote({ status: 'renamed', truncated: true }), { key: 'dv.truncated', openOnGitLab: true }, 'cut off wins over renamed')
  assert.deepEqual(emptyFileNote({ status: 'renamed' }), { key: 'dv.renamedOnly', openOnGitLab: false })
  assert.deepEqual(emptyFileNote({ status: 'modified' }), { key: 'dv.noContentChanges', openOnGitLab: false })
  assert.deepEqual(emptyFileNote({ status: 'added', truncated: false }), { key: 'dv.noContentChanges', openOnGitLab: false })
})

test('an MR or a commit with no files has its own message', () => {
  assert.equal(emptyDiffKey(false), 'diff.mrNoChanges')
  assert.equal(emptyDiffKey(true), 'diff.commitNoChanges')
})

test('line counts come from the MR when it has them, else from its files, else nobody knows', () => {
  const files = [{ additions: 4, deletions: 1 }, { additions: 2, deletions: 0 }]
  assert.deepEqual(lineCounts({ additions: 10, deletions: 3 }, files), { additions: 10, deletions: 3 })
  assert.deepEqual(lineCounts({ additions: 0, deletions: 0 }, files), { additions: 6, deletions: 1 })
  assert.deepEqual(lineCounts({ additions: 0, deletions: 2 }), { additions: 0, deletions: 2 }, 'only deletions is still a count')
  assert.equal(lineCounts({ additions: 0, deletions: 0 }), null)
  assert.equal(lineCounts({ additions: 0, deletions: 0 }, []), null)
  assert.equal(lineCounts({ additions: 0, deletions: 0 }, [{ additions: 0, deletions: 0 }]), null, 'binary files only')
})

test('the size text never prints +0 −0 and leaves out what it does not know', () => {
  const none = { additions: 0, deletions: 0, changedFiles: 0 }
  assert.equal(sizeText({ additions: 10, deletions: 3, changedFiles: 2 }), '+10 −3 in 2 files')
  assert.equal(sizeText({ ...none, changedFiles: 1 }, [{ additions: 4, deletions: 1 }]), '+4 −1 in 1 file')
  assert.equal(sizeText({ ...none, changedFiles: 5 }), '5 files', 'a count of files only')
  assert.equal(sizeText(none, [{ additions: 0, deletions: 0 }, { additions: 0, deletions: 0 }]), '2 files')
  assert.equal(sizeText(none), '')
  assert.equal(sizeText(none, []), '')
})
