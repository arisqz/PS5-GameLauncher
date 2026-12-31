// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const bridge = readFileSync(new URL('../renderer/js/bridge.js', import.meta.url), 'utf8');

function openBridge(protocol) {
  const window = {
    location: { protocol },
    __TAURI__: {
      core: {},
      webviewWindow: { getCurrentWebviewWindow: () => ({ label: 'overlay' }) },
    },
  };
  vm.runInNewContext(bridge, { window, document: new EventTarget() });
  return window;
}

test('WebKitGTK keeps encoded paths, query strings and local media on one origin', () => {
  const { appUrl, appFallbackUrl } = openBridge('app:');
  for (const root of ['art', 'avatar', 'sounds', 'captures', 'capthumbs', 'ui']) {
    const url = appUrl(`app://${root}/A%20B/file?v=2`);
    assert.equal(url, `app://localhost/${root}/A%20B/file?v=2`);
    assert.equal(appUrl(url), url);
    assert.equal(appFallbackUrl(url), null);
  }
  assert.equal(appUrl('https://example.com/image'), 'https://example.com/image');
});

test('WebView2 retains folder mapping and the HTTP fallback', () => {
  const { appUrl, appFallbackUrl } = openBridge('http:');
  const mapped = appUrl('app://art/game/hero.jpg');
  assert.equal(mapped, 'https://art.ps5launcher.example/game/hero.jpg');
  assert.equal(appFallbackUrl(mapped), 'http://app.localhost/art/game/hero.jpg');
  assert.equal(appUrl('app://ui/index.html'), 'http://app.localhost/ui/index.html');
});
