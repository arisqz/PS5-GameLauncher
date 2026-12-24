import test from 'node:test';
import assert from 'node:assert/strict';
import { steamFilter } from '../renderer/js/steamView.js';

const settings = { profileSteamId64:'76561197960265729',filterExpiredSteam:true };
const view = {accounts:[{id:settings.profileSteamId64}],known:['1','2'],others:['3','4'],expired:[2,4,5]};
const game = (steamAppId, extra={}) => ({source:'steam',steamAppId,installed:false,...extra});
test('local history, last owner and other stores', () => {
  const show = steamFilter(settings,view);
  assert.ok(show(game(1)));
  assert.ok(show(game(2,{installed:true})));
  assert.ok(!show(game(2)));
  assert.ok(!show(game(3)));
  assert.ok(show(game(3,{steamLastOwner:settings.profileSteamId64})));
  assert.ok(!show(game(99,{steamLastOwner:'76561197960265730'})));
  assert.ok(show(game(99)));
  assert.ok(show(game(3,{source:'epic'})));
});
test('Steam ownership overrides expiry and keeps locally used shared games', () => {
  const show = steamFilter(settings,{...view,owned:['4']});
  assert.ok(show(game(4)));
  assert.ok(show(game(1)));
  assert.ok(!show(game(99)));
});
test('missing account must not show a different user library', () => {
  const show = steamFilter(settings, {});
  assert.ok(!show(game(1)));
  assert.ok(show(game(1,{source:'manual'})));
  assert.ok(steamFilter({})(game(1)));
});
