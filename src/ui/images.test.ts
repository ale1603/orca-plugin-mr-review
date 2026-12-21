// Where a markdown picture points: absolute links as they are, a project-relative upload made
// absolute with the MR's project, and nothing when there is no MR to resolve it.
import { assert, test } from 'orca/testing'
import { imageSource } from './images.ts'

test('a relative upload becomes the project page URL, which is also what "open in browser" opens', () => {
  const secret = '0123456789abcdef0123456789abcdef'
  assert.deepEqual(imageSource(`/uploads/${secret}/a.png`, 'gitlab.example.com/acme/platform/web'), {
    url: `https://gitlab.example.com/acme/platform/web/uploads/${secret}/a.png`,
    repo: 'gitlab.example.com/acme/platform/web'
  })
  assert.deepEqual(imageSource('https://images.example.com/a.png', 'gitlab.example.com/acme/web'), {
    url: 'https://images.example.com/a.png',
    repo: 'gitlab.example.com/acme/web'
  })
  assert.deepEqual(imageSource('https://images.example.com/a.png'), { url: 'https://images.example.com/a.png' })
})

test('a relative link without an MR is not resolved, never sent as it is', () => {
  assert.equal(imageSource('/uploads/0123456789abcdef0123456789abcdef/a.png'), null)
  assert.equal(imageSource('/uploads/0123456789abcdef0123456789abcdef/a.png', 'nonsense'), null)
  assert.equal(imageSource(''), null)
})
