import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCodexArchiveListing } from './prepare-codex-runtime.mjs';

test('Codex archive checks accept Windows CRLF and Unix LF without weakening member restrictions', () => {
  const files = { 'bin/codex.exe': 'pinned', 'codex-path/rg.exe': 'pinned' };
  for (const newline of ['\n', '\r\n']) {
    const names = ['bin/', 'bin/codex.exe', 'codex-path/', 'codex-path/rg.exe'].join(newline) + newline;
    const details = ['drwx bin/', '-rwx bin/codex.exe', 'drwx codex-path/', '-rwx codex-path/rg.exe'].join(newline) + newline;
    assert.deepEqual(validateCodexArchiveListing(names, details, files), ['bin/', 'bin/codex.exe', 'codex-path/', 'codex-path/rg.exe']);
    for (const unsafe of ['/escape.exe', '../escape.exe', 'bin\\escape.exe', 'bin/unknown.exe']) {
      assert.throws(() => validateCodexArchiveListing(unsafe + newline, '-rwx entry' + newline, files), /清单内/);
    }
    assert.throws(() => validateCodexArchiveListing(names, 'lrwx link' + newline, files), /链接/);
  }
});
