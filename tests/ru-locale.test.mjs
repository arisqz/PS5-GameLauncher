// Run with Node 22+ using node --test tests/ru-locale.test.mjs.
// Zero-dependency checks for the Russian locale and the existing language API.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import de from '../renderer/js/locales/de.js';
import ru from '../renderer/js/locales/ru.js';

const root = new URL('../', import.meta.url);
const read = (file) => readFileSync(new URL(file, root), 'utf8');
const source = read('renderer/js/locales/ru.js');
const placeholders = (text) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
const urls = (text) => text.match(/https?:\/\/[^\s]+/g) || [];

test('Russian locale covers every reference key with a nonempty string', () => {
  for (const key of Object.keys(de)) assert.ok(key in ru, `Missing reference key: ${key}`);
  for (const [key, value] of Object.entries(ru)) {
    assert.equal(typeof value, 'string', key);
    assert.ok(value.trim(), key);
    assert.ok(!value.includes('\uFFFD'), key);
  }
});

test('Russian dictionary has no duplicate keys or accidental template literals', () => {
  const entries = [...source.matchAll(/^\s*"(?:[^"\\]|\\.)*"\s*:/gm)];
  assert.equal(entries.length, Object.keys(ru).length);
  assert.ok(!source.includes('${'));
});

test('all placeholder names and occurrence counts are preserved', () => {
  for (const [key, value] of Object.entries(ru)) {
    assert.deepEqual(placeholders(value), placeholders(key), key);
  }
});

test('intentional line breaks and external URLs are preserved', () => {
  for (const [key, value] of Object.entries(ru)) {
    assert.equal(value.split('\n').length, key.split('\n').length, key);
    assert.deepEqual(urls(value), urls(key), key);
  }
});

test('previously untranslated interface strings have Russian text', () => {
  for (const [key, expected] of Object.entries({
    'Appearance': 'Оформление',
    'Debug': 'Отладка',
    'Cold Boot Animation': 'Анимация холодной загрузки',
    'Xbox Full Screen Experience': 'Полноэкранный режим Xbox',
    'Network': 'Сеть',
    'Controller Layout': 'Раскладка контроллера',
    'YouTube Volume': 'Громкость YouTube',
    'RetroAchievements Username': 'Имя пользователя RetroAchievements',
    'Downloads complete. {n} seconds remaining.': 'Загрузки завершены. Осталось секунд: {n}.',
  })) {
    assert.equal(ru[key], expected, key);
  }
});

test('composite interface strings call the translator with placeholders', () => {
  const storage = read('renderer/js/views/storage.js');
  for (const key of ['Move {n} games to {drive}?', '{names}\\n\\nAll files in these folders will move. Keep the launcher open. If a move fails, the remaining games stay in place.', 'Moving {n} of {total}', 'Moved {n} of {total}', '{size} free']) {
    assert.ok(storage.includes(`t('${key}'`) || storage.includes(`t("${key}"`), key);
  }
  assert.ok(read('renderer/js/views/profileSettings.js').includes("t('Use Change Account in Steam to select {name}. Wait for cloud saves to finish first.', { name: linked.name })"));
  const padTest = read('renderer/js/views/padTest.js');
  assert.ok(padTest.includes("t('{menu} to resume navigation', { menu })"));
  assert.ok(padTest.includes("t('D-pad to navigate · {menu} to test buttons', { menu })"));
});

test('previously untranslated composite strings have Russian text', () => {
  for (const [key, expected] of Object.entries({
    'Move {n} games to {drive}?': 'Переместить игры ({n}) на диск {drive}?',
    'Moving {n} of {total}': 'Перемещение: {n} из {total}',
    'Moved {n} of {total}': 'Перемещено: {n} из {total}',
    '{menu} to resume navigation': '{menu} — продолжить навигацию',
    'D-pad to navigate · {menu} to test buttons': 'Крестовина — навигация · {menu} — проверка кнопок',
  })) {
    assert.equal(ru[key], expected, key);
  }
});

test('Russian is registered exactly once and can be selected explicitly', async () => {
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true });
  globalThis.document = { documentElement: {} };
  const { setLanguage, language, t, LANGUAGES } = await import('../renderer/js/i18n.js');
  assert.equal(LANGUAGES.filter((lang) => lang.value === 'ru').length, 1);
  assert.equal(LANGUAGES.find((lang) => lang.value === 'ru').label, 'Русский');
  setLanguage('ru');
  assert.equal(language(), 'ru');
  assert.equal(globalThis.document.documentElement.lang, 'ru');
  assert.equal(t('Settings'), 'Настройки');
  assert.equal(t('Appearance'), 'Оформление');
});

test('auto selects Russian on ru-RU Windows and unknown languages fall back to English', async () => {
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'ru-RU' }, configurable: true });
  globalThis.document = { documentElement: {} };
  const { setLanguage, language, t } = await import('../renderer/js/i18n.js');
  setLanguage('auto');
  assert.equal(language(), 'ru');
  setLanguage('unknown');
  assert.equal(language(), 'en');
  assert.equal(t('Settings'), 'Settings');
});

test('formatting, English fallback and null inputs retain their behavior', async () => {
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true });
  globalThis.document = { documentElement: {} };
  const { setLanguage, t } = await import('../renderer/js/i18n.js');
  setLanguage('ru');
  assert.equal(t('Playing for {h} h {m} min', { h: 2, m: 15 }), 'В игре 2 ч 15 мин');
  assert.equal(t('Downloads complete. {n} seconds remaining.', { n: 3 }), 'Загрузки завершены. Осталось секунд: 3.');
  assert.equal(t('Not a registered string: {n}', { n: 42 }), 'Not a registered string: 42');
  assert.equal(t(null), null);
  assert.equal(t(''), '');
  setLanguage('en');
  assert.equal(t('Settings'), 'Settings');
});
