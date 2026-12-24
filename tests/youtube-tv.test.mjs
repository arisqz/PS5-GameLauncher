// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../src-tauri/src/youtube-tv.js', import.meta.url), 'utf8');
const player = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
function guest(pathname = '/tv', origin = 'https://www.youtube.com') {
  class Response {
    constructor(url, body) { this.url = url; this.body = body; }
    async json() { return JSON.parse(this.body); }
    async text() { return this.body; }
  }
  class XMLHttpRequest {
    responseURL = player;
    readyState = 4;
    get responseText() { return this.body; }
    get response() { return JSON.parse(this.body); }
  }
  const top = {};
  const MediaSource = { isTypeSupported: (type) => !/av99|99\.99/.test(type) };
  const window = { location: { origin, pathname }, top, self: top, Response, XMLHttpRequest, MediaSource };
  window.window = window;
  runInNewContext(script, window);
  return window;
}

test('TV rejects impossible MSE capability probes while keeping 4K60 codecs enabled', () => {
  const tv = guest();
  for (const impossible of [
    'video/webm; codecs="vp9"; width=99999',
    'video/webm; codecs="vp9"; height=99999',
    'video/webm; codecs="vp9"; framerate=9999',
    'video/webm; codecs="vp9"; bitrate=2000000000',
    'video/webm; codecs="vp9"; eotf=catavision',
    'audio/webm; codecs="opus"; channels=99',
    'video/webm; codecs="vp9"; cryptoblockformat=invalidformat',
    'video/webm; codecs="vp9"; decode-to-texture=nope',
    'video/webm; codecs="vp9"; experimental=invalid',
  ]) {
    assert.equal(tv.MediaSource.isTypeSupported(impossible), false, impossible);
  }
  for (const valid of [
    'video/webm; codecs="vp9"; width=3840; height=2160; framerate=60; bitrate=20000000',
    'video/mp4; codecs="av01.0.13M.08"; width=3840; height=2160; framerate=60',
    'video/webm; codecs="vp9"; eotf=bt709',
    'video/webm; codecs="vp9"; eotf=smpte2084',
    'audio/webm; codecs="opus"; channels=6',
    'video/webm; codecs="vp9"; cryptoblockformat=subsample',
    'video/webm; codecs="vp9"; decode-to-texture=true',
    'video/webm; codecs="vp9"; experimental=allowed',
  ]) {
    assert.equal(tv.MediaSource.isTypeSupported(valid), true, valid);
  }
});

test('TV removes player ad slots while preserving video, subtitles and playback status', async () => {
  const tv = guest();
  const content = { streamingData: { formats: [1] }, captions: {}, playabilityStatus: { status: 'OK' } };
  const withAds = { ...content, adSlots: [{}], adPlacements: [{}], playerAds: [{}], adBreakHeartbeatParams: {} };
  tv.ytInitialPlayerResponse = { ...withAds };
  assert.deepEqual(tv.ytInitialPlayerResponse, content);
  const response = new tv.Response(player, JSON.stringify(withAds));
  assert.deepEqual(await response.json(), content);
  assert.deepEqual(JSON.parse(await response.text()), content);
  const xhr = new tv.XMLHttpRequest();
  xhr.body = JSON.stringify({ playerResponse: withAds });
  assert.deepEqual(xhr.response.playerResponse, content);
  assert.deepEqual(JSON.parse(xhr.responseText).playerResponse, content);
  xhr.readyState = 3;
  assert.equal(xhr.responseText, xhr.body);
});

test('TV leaves unrelated responses, account pages and malformed input alone', async () => {
  const body = '{"adSlots":[1]}';
  for (const tv of [guest('/watch'), guest('/tv', 'https://accounts.google.com')]) {
    assert.equal(await new tv.Response(player, body).text(), body);
  }
  const tv = guest();
  assert.equal(await new tv.Response(player.replace('player?', 'player_other?'), body).text(), body);
  assert.equal(await new tv.Response(player, body.slice(0, -1)).text(), body.slice(0, -1));
});
