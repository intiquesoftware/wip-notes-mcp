import { test } from 'node:test'
import assert from 'node:assert/strict'
import { htmlToTiptap } from '../html-to-tiptap.js'

function findByType(doc, type) {
  const out = []
  const walk = (node) => {
    if (!node) return
    if (node.type === type) out.push(node)
    if (node.content) node.content.forEach(walk)
  }
  doc.content.forEach(walk)
  return out
}

test('single image wrapped in a Google Docs sizing <span> is embedded', () => {
  const html = `<p><span style="overflow:hidden; display:inline-block; width:286.13px; height:381.50px;"><img src="images/image1.png" title=""></span></p>`
  const imgs = findByType(htmlToTiptap(html), 'image')
  assert.equal(imgs.length, 1)
  assert.equal(imgs[0].attrs.src, 'images/image1.png')
})

test('unwrapped image (direct child of <p>) still embeds', () => {
  const html = `<p><img src="images/image1.png" alt="a photo"></p>`
  const imgs = findByType(htmlToTiptap(html), 'image')
  assert.equal(imgs.length, 1)
  assert.equal(imgs[0].attrs.alt, 'a photo')
})

test('image nested two levels deep (div > span > img) still embeds', () => {
  const html = `<p><div><span style="width:100px;"><img src="deep.png"></span></div></p>`
  const imgs = findByType(htmlToTiptap(html), 'image')
  assert.equal(imgs.length, 1)
  assert.equal(imgs[0].attrs.src, 'deep.png')
})

test('imageMap resolves a fetched data: URI through a wrapper span', () => {
  const html = `<p><span style="width:1px;"><img src="https://example.com/pic.png"></span></p>`
  const map = new Map([['https://example.com/pic.png', 'data:image/png;base64,AAAA']])
  const imgs = findByType(htmlToTiptap(html, map), 'image')
  assert.equal(imgs.length, 1)
  assert.equal(imgs[0].attrs.src, 'data:image/png;base64,AAAA')
})

// Real-world fixture: a Google Docs "Web page (.html)" export puts every
// image in a sizing <span>, mixed with plain paragraphs and inline marks.
const googleDocsFixture = `<!DOCTYPE html>
<html>
<head><title>ChatGPT Image 2 Poster Prompts</title></head>
<body>
<p dir="ltr"><span>Reference gallery for the poster series. See the </span><a href="https://example.com/brief">campaign brief</a><span> for context.</span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:286.13px; height:381.50px;"><img src="images/image1.png" title=""></span></p>
<p dir="ltr"><span>Caption for the first product image, </span><b>bold note</b><span> included.</span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:400.00px; height:300.00px;"><img src="images/image2.png" title=""></span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:400.00px; height:300.00px;"><img src="images/image3.png" title=""></span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:400.00px; height:300.00px;"><img src="images/image4.png" title=""></span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:400.00px; height:300.00px;"><img src="images/image5.png" title=""></span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:400.00px; height:300.00px;"><img src="images/image6.png" title=""></span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:400.00px; height:300.00px;"><img src="images/image7.png" title=""></span></p>
<p dir="ltr"><span style="overflow:hidden; display:inline-block; width:400.00px; height:300.00px;"><img src="images/image8.png" title=""></span></p>
</body>
</html>`

test('real Google Docs export: all 8 wrapped images embed', () => {
  const imgs = findByType(htmlToTiptap(googleDocsFixture), 'image')
  assert.equal(imgs.length, 8)
  assert.deepEqual(
    imgs.map((i) => i.attrs.src).sort(),
    Array.from({ length: 8 }, (_, i) => `images/image${i + 1}.png`)
  )
})

test('real Google Docs export: link mark on a hyperlink survives', () => {
  const texts = findByType(htmlToTiptap(googleDocsFixture), 'text')
  const linked = texts.find((t) => t.text === 'campaign brief')
  assert.ok(linked, 'expected a "campaign brief" text node')
  assert.ok(
    linked.marks?.some((m) => m.type === 'link' && m.attrs.href === 'https://example.com/brief'),
    `expected link mark, got ${JSON.stringify(linked.marks)}`
  )
})

test('real Google Docs export: bold mark survives alongside image paragraphs', () => {
  const texts = findByType(htmlToTiptap(googleDocsFixture), 'text')
  const bolded = texts.find((t) => t.text === 'bold note')
  assert.ok(bolded, 'expected a "bold note" text node')
  assert.ok(bolded.marks?.some((m) => m.type === 'bold'))
})

test('real Google Docs export: paragraph text around images is preserved', () => {
  const texts = findByType(htmlToTiptap(googleDocsFixture), 'text').map((t) => t.text)
  assert.ok(texts.some((t) => t.includes('Reference gallery')))
  assert.ok(texts.some((t) => t.includes('Caption for the first product image')))
})
