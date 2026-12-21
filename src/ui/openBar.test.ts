import { assert, test } from 'orca/testing'
import { setLang, type Lang } from '../shared/i18n.ts'
import { linkPlaceholders, linkState, pickPlaceholder, searchPlaceholders } from './openBar.ts'

const HOST = 'gitlab.example.com'

test('the open bar enables "Abrir" only for an MR link or group/project!123', () => {
  assert.deepEqual(linkState(''), { kind: 'empty' })
  assert.deepEqual(linkState('   '), { kind: 'empty' })
  for (const text of [`https://${HOST}/acme`, 'acme/web', `https://${HOST}/acme/web/-/issues/3`, 'arreglar el login']) {
    assert.equal(linkState(text, HOST).kind, 'invalid', text)
  }
  // A bare `group/project!7` needs a default host to be a link.
  assert.equal(linkState('acme/web!7').kind, 'invalid')
  const cases: [string, string][] = [
    [`https://${HOST}/acme/web/-/merge_requests/7`, `${HOST}/acme/web!7`],
    [`  https://${HOST}/acme/web/-/merge_requests/7/diffs#note_1  `, `${HOST}/acme/web!7`],
    [`mirá https://${HOST}/Acme/Web/-/merge_requests/12#note_99 porfa`, `${HOST}/acme/web!12`],
    [`https://${HOST}/acme/platform/web/-/merge_requests/3`, `${HOST}/acme/platform/web!3`],
    ['acme/web!7', `${HOST}/acme/web!7`]
  ]
  for (const [text, label] of cases) {
    const state = linkState(text, HOST)
    assert.equal(state.kind, 'mr', text)
    if (state.kind === 'mr') {
      assert.equal(state.label.toLowerCase(), label, text)
      assert.equal(state.number, Number(label.split('!')[1]), text)
    }
  }
})

test('the open bar reads several links (a pasted chat message) as "Open N MRs"', () => {
  const state = linkState(`review pls https://${HOST}/acme/web/-/merge_requests/7 and acme/tools!3, also https://${HOST}/acme/web/-/merge_requests/7/diffs`, HOST)
  assert.equal(state.kind, 'many')
  if (state.kind === 'many') {
    assert.deepEqual(state.labels, [`${HOST}/acme/web!7`, `${HOST}/acme/tools!3`])
    assert.deepEqual(state.refs.map((r) => r.number), [7, 3])
  }
  // One distinct MR, even written twice, is a single "Open".
  assert.equal(linkState(`acme/web!7 https://${HOST}/acme/web/-/merge_requests/7`, HOST).kind, 'mr')
})

test('placeholders shrink to the longest one that fits, never past the shortest', () => {
  const perChar = (text: string) => text.length * 7
  setLang('es')
  const link = linkPlaceholders()
  assert.equal(pickPlaceholder(link, 1000, perChar), link[0])
  assert.equal(pickPlaceholder(link, link[1].length * 7, perChar), link[1])
  assert.equal(pickPlaceholder(link, 10, perChar), link[2])
  assert.equal(pickPlaceholder(searchPlaceholders(), 150, perChar), 'Filtrar…')
  assert.equal(pickPlaceholder(searchPlaceholders(), 190, perChar), 'Filtrar por título o autor')
  setLang('en')
  assert.deepEqual(linkPlaceholders(), ['Paste an MR URL or group/project!123…', 'Paste an MR URL…', 'MR URL…'])
  assert.equal(pickPlaceholder(searchPlaceholders(), 190, perChar), 'Filter by title or author')
  assert.equal(pickPlaceholder([], 100, perChar), '')
  // Longest first in both languages, so a wider input never shows a shorter text than a narrower one.
  for (const language of ['en', 'es'] as Lang[]) {
    setLang(language)
    for (const list of [linkPlaceholders(), searchPlaceholders()]) {
      for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].length > list[i].length, `${language}: ${list[i]}`)
    }
  }
  setLang('en')
})
