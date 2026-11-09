import { test } from 'node:test'
import assert from 'node:assert/strict'
import { looksLikeMarkup, assertPlainText } from '../content-guard.js'

test('looksLikeMarkup: plain text is not markup', () => {
  assert.equal(looksLikeMarkup('Just some plain notes.\n\nSecond paragraph.'), false)
  assert.equal(looksLikeMarkup(''), false)
  assert.equal(looksLikeMarkup(undefined), false)
})

test('looksLikeMarkup: detects HTML tags', () => {
  assert.equal(looksLikeMarkup('<p>hello</p>'), true)
  assert.equal(looksLikeMarkup('<!DOCTYPE html><html><body>x</body></html>'), true)
  assert.equal(looksLikeMarkup('some text <strong>bold</strong> more text'), true)
})

test('looksLikeMarkup: detects markdown headings', () => {
  assert.equal(looksLikeMarkup('# Heading\ntext'), true)
  assert.equal(looksLikeMarkup('### Sub-heading'), true)
})

test('looksLikeMarkup: detects markdown checklists', () => {
  assert.equal(looksLikeMarkup('- [ ] todo item'), true)
  assert.equal(looksLikeMarkup('- [x] done item'), true)
  assert.equal(looksLikeMarkup('* [ ] todo item'), true)
})

test('looksLikeMarkup: plain text with a literal # or - is not flagged', () => {
  // '#' not followed by a space, or '-' not forming a checklist, shouldn't false-positive
  assert.equal(looksLikeMarkup('Issue #123 needs a fix'), false)
  assert.equal(looksLikeMarkup('- just a bullet, not a checklist'), false)
})

test('assertPlainText: throws on markup, is silent on plain text', () => {
  assert.throws(() => assertPlainText('<p>hi</p>'), /must be plain text/)
  assert.throws(() => assertPlainText('# Heading'), /must be plain text/)
  assert.doesNotThrow(() => assertPlainText('Just plain text.'))
  assert.doesNotThrow(() => assertPlainText(undefined))
  assert.doesNotThrow(() => assertPlainText(''))
})
