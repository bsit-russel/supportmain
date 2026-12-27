import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestJson } from './latest-json.mjs';

const base = 'https://github.com/example/repo/releases/download/desktop-v0.1.1';
const platforms = {
  'windows-x86_64': { file: 'SupportMain_0.1.1_x64-setup.exe', signature: 'abc\n' },
  'linux-x86_64': { file: 'SupportMain_0.1.1_amd64.AppImage', signature: 'def' },
};

test('lists each platform with its signature and download address', () => {
  const json = latestJson({
    version: '0.1.1',
    notes: ' Fixes. ',
    baseUrl: base + '/',
    platforms,
    date: new Date('2026-12-27T00:00:00Z'),
  });
  assert.equal(json.version, '0.1.1');
  assert.equal(json.notes, 'Fixes.');
  assert.equal(json.pub_date, '2026-12-27T00:00:00.000Z');
  assert.deepEqual(json.platforms['windows-x86_64'], {
    signature: 'abc',
    url: `${base}/SupportMain_0.1.1_x64-setup.exe`,
  });
  assert.equal(json.platforms['linux-x86_64'].url, `${base}/SupportMain_0.1.1_amd64.AppImage`);
});

test('refuses a missing signature, a plain http address and an odd version', () => {
  assert.throws(() =>
    latestJson({
      version: '0.1.1',
      notes: '',
      baseUrl: base,
      platforms: { 'windows-x86_64': { file: 'a.exe', signature: ' ' } },
    }),
  );
  assert.throws(() =>
    latestJson({ version: '0.1.1', notes: '', baseUrl: 'http://x/y', platforms }),
  );
  assert.throws(() => latestJson({ version: '1.x', notes: '', baseUrl: base, platforms }));
  assert.throws(() => latestJson({ version: '0.1.1', notes: '', baseUrl: base, platforms: {} }));
});
