import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('반복문의 임시 파일 쓰기와 미확인 대상 또는 보호 파일 쓰기를 구분한다', () => {
  const code = `import importlib.util, sys
s=importlib.util.spec_from_file_location('targets',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
prefix='from pathlib import Path\\n'
safe=prefix+'files=["a","b"]\\nfor i,f in enumerate(files):\\n for label in ["base","ours"]:\\n  Path(f"/private/tmp/out-{i}-{label}").write_bytes(b"x")'
protected=prefix+'files=[".claude/hooks/x"]\\nfor i,f in enumerate(files):\\n Path(f).write_text("x")'
changed=prefix+'files=["/private/tmp/a"]\\nfiles.append(".claude/hooks/x")\\nfor i,f in enumerate(files):\\n Path(f).write_text("x")'
unknown=prefix+'import sys\\nfor f in sys.argv[1:]:\\n Path(f).write_text("x")'
shadowed=prefix+'files=["/private/tmp/a"]\\ndef edit(files):\\n for i,f in enumerate(files):\\n  Path(f).write_text("x")\\nedit([".claude/hooks/x"])'
wildcard=prefix+'from other import *\\nfor i,f in enumerate(["/private/tmp/a"]):\\n Path(f).write_text("x")'
assert m.python_targets(safe,[],"/repo") == ["/private/tmp/out-0-base","/private/tmp/out-0-ours","/private/tmp/out-1-base","/private/tmp/out-1-ours"]
assert m.python_targets(protected,[],"/repo") == ["/repo/.claude/hooks/x"]
assert m.python_targets(changed,[],"/repo") is None
assert m.python_targets(unknown,[],"/repo") is None
assert m.python_targets(shadowed,[],"/repo") is None
assert m.python_targets(wildcard,[],"/repo") is None
`;
  const target = process.env.TARGET_FILE || fileURLToPath(new URL('./bash_write_targets.py', import.meta.url));
  const run = spawnSync('python3', ['-c', code, target], { encoding: true });
  assert.equal(run.status, 0, run.stderr);
});
