import test from 'node:test';
import assert from 'node:assert/strict';
import { designColors, DEFAULT_COLORS, hsv, toHex, customLight } from '../renderer/js/ui/designColors.js';
import { setLightTheme, particleColors, lightEntry, fallbackColors } from '../renderer/js/ui/ps5light.js';

test('custom colours fall back independently and never inject CSS from a settings file', () => {
  const values = designColors({ designColors: ['#ff00aa', '#123;display:none', null, [], '#00bb00'] });
  assert.deepEqual(values, ['#FF00AA', ...DEFAULT_COLORS.slice(1,4), '#00BB00']);
  assert.deepEqual(designColors({}), DEFAULT_COLORS);
});

test('opening and closing a picker does not change the stored colour', () => {
  for (const c of [...DEFAULT_COLORS, '#000000', '#FFFFFF', '#929292', '#FFFF00', '#800000', '#00FF40', '#0000FE']) {
    assert.equal(toHex(hsv(c)), c);
  }
});

test('the rays and both floor lights share a colour independently of the background', () => {
  const base = [...Array(6).fill([0.3, 0.1, 0.2]), 0.45, 1, 0.008];
  const result = customLight(['#000010', '#FF0000'], base);
  for (const i of [0,1,3,4]) assert.deepEqual(result[i], [0.3,0,0]);
  assert.ok(result[5][2] > 0 && result[5][0] === 0);
  assert.deepEqual(result.slice(6), base.slice(6));
});

test('a live custom palette updates without changing the original presets', () => {
  const colors = ['#000000','#00FF00','#FF0000','#00FF00','#0000FF'];
  setLightTheme(5,colors);
  assert.equal(lightEntry(5, {dim:true}),21);
  assert.deepEqual([...particleColors()], [1,0,0,0,1,0,0,0,1]);
  assert.deepEqual(fallbackColors()[5],[0,0,0]);
  setLightTheme(5, [...colors.slice(0,4),'#000000']);
  assert.equal(particleColors()[8], 0);
  setLightTheme(3);
  assert.equal(particleColors(),null);
  assert.equal(fallbackColors(),null);
  assert.equal(lightEntry(3),12);
  setLightTheme(0);
});
