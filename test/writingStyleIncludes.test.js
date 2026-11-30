'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectDocument } = require('../native-host/src/writingStyleRuntime');

function doc(body) {
  return '\\documentclass{article}\n\\begin{document}\n' + body + '\n\\end{document}\n';
}

function file(path, content) {
  return { path, content };
}

test('nested includes resolve against the root document folder first', () => {
  const result = projectDocument([
    file('main.tex', doc('Root sentence.\n\\input{chapters/intro}')),
    file('chapters/intro.tex', 'Intro sentence.\n\\input{chapters/intro-figs}'),
    file('chapters/intro-figs.tex', 'Figure sentence.')
  ], 'paper');
  assert.deepEqual(result.lines, ['Root sentence.', 'Intro sentence.', 'Figure sentence.']);
  assert.deepEqual(result.origins.map(origin => origin.path), ['main.tex', 'chapters/intro.tex', 'chapters/intro-figs.tex']);
});

test('includes fall back to the including file folder for subfiles-style layouts', () => {
  const result = projectDocument([
    file('main.tex', doc('\\include{chapters/a}')),
    file('chapters/a.tex', 'Chapter text.\n\\input{b}'),
    file('chapters/b.tex', 'Sibling text.')
  ], 'paper');
  assert.deepEqual(result.lines, ['Chapter text.', 'Sibling text.']);
});

test('the root-relative candidate wins when both candidates exist', () => {
  const result = projectDocument([
    file('main.tex', doc('\\input{sections/methods}')),
    file('sections/methods.tex', '\\input{common}'),
    file('common.tex', 'Root common.'),
    file('sections/common.tex', 'Section common.')
  ], 'paper');
  assert.deepEqual(result.lines, ['Root common.']);
});

test('the root folder is the main document folder when the project nests it', () => {
  const result = projectDocument([
    file('paper/main.tex', doc('\\input{parts/one}')),
    file('paper/parts/one.tex', '\\input{parts/two}'),
    file('paper/parts/two.tex', 'Two.')
  ], 'paper');
  assert.equal(result.mainPath, 'paper/main.tex');
  assert.deepEqual(result.lines, ['Two.']);
});

test('a missing include still fails as an incomplete reference', () => {
  assert.throws(() => projectDocument([
    file('main.tex', doc('\\input{chapters/intro}')),
    file('chapters/intro.tex', '\\input{chapters/missing}')
  ], 'paper'), error => error.code === 'writing_style_reference_incomplete');
});

test('includes that leave the project are rejected', () => {
  assert.throws(() => projectDocument([
    file('main.tex', doc('\\input{../outside}'))
  ], 'paper'), error => error.code === 'writing_style_reference_path');
  assert.throws(() => projectDocument([
    file('main.tex', doc('\\input{chapters/a}')),
    file('chapters/a.tex', '\\input{../../outside}')
  ], 'paper'), error => error.code === 'writing_style_reference_path');
});

test('a subfile may still reach a root file through ../ when the root candidate escapes', () => {
  const result = projectDocument([
    file('main.tex', doc('\\input{chapters/a}')),
    file('chapters/a.tex', '\\input{../shared}'),
    file('shared.tex', 'Shared text.')
  ], 'paper');
  assert.deepEqual(result.lines, ['Shared text.']);
});
