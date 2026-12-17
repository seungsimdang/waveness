import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const project = resolve(import.meta.dirname, '..');
const hook = join(project, '.codex/hooks/workflow-gate.py');
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

function fixture(run) {
  const temp = mkdtempSync(join(tmpdir(), 'workflow-gate-'));
  const root = join(temp, 'project');
  const bin = join(temp, 'bin');
  mkdirSync(root);
  mkdirSync(bin);
  const env = { ...clean, CODEX_THREAD_ID: 'fixture', CODEX_WORKFLOW_GATE_DIR: join(temp, 'state'), PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
  const git = args => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(['init', '-b', 'develop']);
  git(['-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '--allow-empty', '-m', 'fixture']);
  mkdirSync(join(root, '.harness'));
  mkdirSync(join(root, '.codex'));
  writeFileSync(join(root, '.harness/fixture.test.mjs'), "import test from 'node:test'; test('검증 입력', () => {});\n");
  writeFileSync(join(root, '.codex/example.py'), '# 실제 변경 입력\n');
  writeFileSync(join(bin, 'codex'), '#!/usr/bin/env python3\nimport json, os, pathlib, sys\npathlib.Path(sys.argv[sys.argv.index("-o")+1]).write_text(os.environ.get("WORKFLOW_TEST_VERDICT", "{\\"block\\": false, \\"reason\\": \\"허용\\"}"))\n');
  chmodSync(join(bin, 'codex'), 0o755);
  const call = (event, extra = {}, custom = {}) => {
    const result = spawnSync('python3', [hook], { cwd: root, env: { ...env, ...custom }, encoding: 'utf8', input: JSON.stringify({ hook_event_name: event, session_id: 'fixture', cwd: root, ...extra }) });
    assert.equal(result.status, 0, result.stderr);
    return { ...result, decision: result.stdout.trim() ? JSON.parse(result.stdout) : null };
  };
  const verify = (custom = {}, command = ['node', '--test', '.harness/fixture.test.mjs']) => spawnSync('python3', [hook, 'verify', '--', ...command], { cwd: root, env: { ...env, ...custom }, encoding: 'utf8' });
  const tool = (name, input = {}, extra = {}, custom = {}) => call('PreToolUse', { tool_name: name, tool_input: input, ...extra }, custom);
  try { run({ root, temp, env, git, call, tool, verify }); }
  finally { rmSync(temp, { recursive: true, force: true }); }
}

const blocked = result => result.decision?.decision === 'block' || result.decision?.hookSpecificOutput?.permissionDecision === 'deny';

test('최신 검증 전 리뷰·다음 작업·커밋 전환을 막고 조회·진단은 허용', () => fixture(({ tool }) => {
  for (const name of ['collaborationspawn_agent', 'collaborationfollowup_task', 'Agent']) assert.ok(blocked(tool(name, { message: 'opaque-reference' })), name);
  assert.ok(blocked(tool('Bash', { command: 'git commit -m message' })));
  for (const command of ["rg -n -A 45 '리뷰|검증' src", 'git status --short', 'cat .codex/example.py', 'python3 -c pass']) assert.ok(!blocked(tool('Bash', { command })), command);
}));

test('프로젝트 설정의 타입 검사 명령을 실행하고 통과 근거를 기록', () => fixture(({ verify, root, temp, env }) => {
  const command = ['pnpm', 'run', 'type-check'];
  writeFileSync(join(root, '.harness/checks.json'), JSON.stringify({ typecheck: [command] }));
  writeFileSync(join(temp, 'bin/pnpm'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(temp, 'bin/pnpm'), 0o755);
  const result = verify({}, command);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /최신 변경 검증 기록: typecheck/);
  const state = JSON.parse(readFileSync(join(env.CODEX_WORKFLOW_GATE_DIR, requireStateName(env.CODEX_WORKFLOW_GATE_DIR)), 'utf8'));
  assert.equal(state.checks.typecheck.exit_code, 0);
  assert.ok(state.checks.typecheck.snapshot);
}));

test('실제 검증 종료 뒤 전환을 허용하고 후속 수정은 기존 통과를 무효화', () => fixture(({ verify, tool, root }) => {
  const result = verify();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!blocked(tool('collaborationspawn_agent', { message: 'opaque-reference' })));
  writeFileSync(join(root, '.codex/example.py'), '# 검증 뒤 수정\n');
  assert.ok(blocked(tool('collaborationspawn_agent', { message: 'opaque-reference' })));
}));

test('검증 실패나 입력 변경은 성공 근거를 남기지 않음', () => fixture(({ verify, tool, root }) => {
  writeFileSync(join(root, '.harness/fixture.test.mjs'), "throw new Error('의도된 검증 실패');\n");
  assert.notEqual(verify().status, 0);
  assert.ok(blocked(tool('collaborationspawn_agent')));
  writeFileSync(join(root, '.harness/fixture.test.mjs'), "import {writeFileSync} from 'node:fs'; writeFileSync('.codex/example.py', '# 검증 중 변경');\n");
  const changed = verify();
  assert.equal(changed.status, 2);
  assert.match(changed.stderr, /입력 파일이 바뀌어/);
  assert.ok(blocked(tool('collaborationspawn_agent')));
}));

test('실행 시작·본문 성공 문구·출처 없는 종료 코드로는 인증하지 않음', () => fixture(({ call, tool }) => {
  for (const response of [{ exit_code: 0, session_id: 4 }, { output: 'exit_code: 0 성공' }, { exit_code: 0 }]) {
    call('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'node --test .harness/fixture.test.mjs' }, tool_response: response });
    assert.ok(blocked(tool('collaborationspawn_agent')));
  }
}));

test('호출 식별자와 동일 파일 상태가 일치한 구조화 종료만 인증', () => fixture(({ call, tool }) => {
  const input = { tool_name: 'Bash', tool_input: { command: 'node --test .harness/fixture.test.mjs' }, tool_use_id: 'check-1' };
  call('PreToolUse', input);
  call('PostToolUse', { ...input, tool_response: { exit_code: 0 } });
  assert.ok(!blocked(tool('collaborationspawn_agent')));
}));

test('장시간 검사는 같은 세션의 실제 성공 종료와 동일한 파일 상태일 때만 인증', () => fixture(({ call, tool, root }) => {
  const start = (id, session) => {
    const input = { tool_name: 'Bash', tool_input: { command: 'node --test .harness/fixture.test.mjs' }, tool_use_id: id };
    call('PreToolUse', input);
    call('PostToolUse', { ...input, tool_response: { session_id: session } });
  };
  const poll = (session, response) => call('PostToolUse', { tool_name: 'write_stdin', tool_input: { session_id: session }, tool_use_id: `poll-${session}`, tool_response: response });
  start('first', 101);
  poll(102, { exit_code: 0 });
  poll(101, { session_id: 101, exit_code: 0 });
  assert.ok(blocked(tool('collaborationspawn_agent')));
  poll(101, { exit_code: 0 });
  assert.ok(!blocked(tool('collaborationspawn_agent')));
  start('failed', 103);
  poll(103, { exit_code: 1 });
  poll(103, { exit_code: 0 });
  assert.ok(blocked(tool('collaborationspawn_agent')));
  start('changed', 104);
  writeFileSync(join(root, '.codex/example.py'), '# 실행 중 변경\n');
  poll(104, { exit_code: 0 });
  assert.ok(blocked(tool('collaborationspawn_agent')));
}));

test('이전 장시간 검사의 늦은 성공은 최신 실패를 덮지 않음', () => fixture(({ call, tool }) => {
  const input = { tool_name: 'Bash', tool_input: { command: 'node --test .harness/fixture.test.mjs' }, tool_use_id: 'old-async' };
  call('PreToolUse', input);
  call('PostToolUse', { ...input, tool_response: { session_id: 201 } });
  const latest = { ...input, tool_use_id: 'new-async' };
  call('PreToolUse', latest);
  call('PostToolUse', { ...latest, tool_response: { exit_code: 1 } });
  call('PostToolUse', { tool_name: 'write_stdin', tool_input: { session_id: 201 }, tool_use_id: 'poll-old', tool_response: { exit_code: 0 } });
  assert.ok(blocked(tool('collaborationspawn_agent')));
}));

test('다른 저장소에서 시작한 장시간 검사는 해당 저장소에만 기록', () => fixture(({ call, tool, git, temp }) => {
  const other = join(temp, 'other');
  git(['init', '-b', 'develop', other]);
  git(['-C', other, '-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'fixture']);
  mkdirSync(join(other, '.harness'));
  mkdirSync(join(other, '.codex'));
  writeFileSync(join(other, '.harness/fixture.test.mjs'), "import test from 'node:test'; test('검증 입력', () => {});\n");
  writeFileSync(join(other, '.codex/example.py'), '# 변경\n');
  const input = { tool_name: 'exec_command', tool_input: { cmd: 'node --test .harness/fixture.test.mjs', workdir: other }, tool_use_id: 'other-check' };
  call('PreToolUse', input);
  call('PostToolUse', { ...input, tool_response: { session_id: 301 } });
  call('PostToolUse', { tool_name: 'write_stdin', tool_input: { session_id: 301 }, tool_use_id: 'other-poll', tool_response: { exit_code: 0 } });
  assert.ok(!blocked(tool('Bash', { command: `git -C "${other}" commit -m message` })));
  assert.ok(blocked(tool('collaborationspawn_agent')));
}));

test('동일 입력이라도 재검증 시작·실패 뒤 이전 통과를 재사용하지 않음', () => fixture(({ call, tool, verify }) => {
  assert.equal(verify().status, 0);
  const input = { tool_name: 'Bash', tool_input: { command: 'node --test .harness/fixture.test.mjs' }, tool_use_id: 'rerun' };
  call('PreToolUse', input);
  assert.ok(blocked(tool('collaborationspawn_agent')));
  call('PostToolUse', { ...input, tool_response: { exit_code: 1 } });
  assert.ok(blocked(tool('collaborationspawn_agent')));
}));

test('의미 판정은 전환·Stop에만 경량 모델(gpt-6-luna, medium)로 호출하고 일반 편집·진단은 생략', () => fixture(({ call, tool, verify, temp }) => {
  const argsLog = join(temp, 'judge-args.txt');
  writeFileSync(join(temp, 'bin/codex'), `#!/usr/bin/env python3\nimport os, pathlib, sys\npathlib.Path(${JSON.stringify(argsLog)}).write_text(" ".join(sys.argv[1:]))\npathlib.Path(${JSON.stringify(argsLog + ".request")}).write_text(sys.stdin.read())\npathlib.Path(sys.argv[sys.argv.index("-o")+1]).write_text(os.environ.get("WORKFLOW_TEST_VERDICT", "{\\"block\\": false, \\"reason\\": \\"허용\\"}"))\n`);
  chmodSync(join(temp, 'bin/codex'), 0o755);
  call('UserPromptSubmit', { prompt: '검증 후 판단해. 대상이나 순서를 임의 변경하지 마.' });
  const verdict = { WORKFLOW_TEST_VERDICT: JSON.stringify({ block: true, reason: '검증 전에 승인 범위를 변경하려 합니다.' }) };
  for (const name of ['Edit', 'Write', 'apply_patch', 'Delete']) assert.ok(!blocked(tool(name, { file_path: '.codex/example.py' }, {}, verdict)), name);
  assert.ok(!blocked(tool('Bash', { command: 'node -e "process.exit(0)"' }, {}, verdict)));
  assert.ok(!blocked(tool('Bash', { command: 'rg -n "git commit" .codex' }, {}, verdict)));
  assert.ok(!existsSync(argsLog));
  assert.equal(verify().status, 0);
  const transcript = join(temp, 'approval-context.jsonl');
  const reply = '<send_user_message_question_reply>[{\"question\":\"수정 후 커밋하고 동기화할까요?\",\"answer\":\"적용\"}]</send_user_message_question_reply>';
  writeFileSync(transcript, JSON.stringify({ payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: reply }] } }) + '\n');
  assert.ok(blocked(tool('collaborationspawn_agent', {}, { transcript_path: transcript }, verdict)));
  const invoked = readFileSync(argsLog, 'utf8');
  const request = JSON.parse(readFileSync(argsLog + '.request', 'utf8'));
  assert.equal('verify' in request.proposed_action, false);
  assert.deepEqual(request.verification.approval_question_replies, [{ question: '수정 후 커밋하고 동기화할까요?', answer: '적용' }]);
  assert.match(request.policy, /커밋 전 검증은 현재 스테이징.*verification\.committed를 요구하지 않는다/);
  assert.deepEqual(request.verification.missing, []);
  assert.equal(request.verification.checks.harness.snapshot, request.verification.snapshot);
  assert.match(invoked, /-m gpt-6-luna/);
  assert.match(invoked, /model_reasoning_effort="medium"/);
  assert.ok(blocked(call('Stop', { last_assistant_message: '작업 완료' }, verdict)));
}));

test('커밋 의미 판정에 실제 대상과 스테이징 검증 근거를 전달한다', () => fixture(({ call, tool, verify, git, temp, root }) => {
  const requestFile = join(temp, 'commit-request.json');
  writeFileSync(join(temp, 'bin/codex'), `#!/usr/bin/env python3\nimport pathlib, sys\npathlib.Path(${JSON.stringify(requestFile)}).write_text(sys.stdin.read())\npathlib.Path(sys.argv[sys.argv.index("-o")+1]).write_text('{"block":false,"reason":"허용"}')\n`);
  chmodSync(join(temp, 'bin/codex'), 0o755);
  git(['add', '.codex/example.py', '.harness/fixture.test.mjs']);
  call('UserPromptSubmit', { prompt: '검증 후 커밋해.' });
  assert.equal(verify().status, 0);
  assert.ok(!blocked(tool('Bash', { command: 'git commit -m message' })));
  const request = JSON.parse(readFileSync(requestFile, 'utf8'));
  assert.equal(request.verification.pending_commits[0].repository, realpathSync(root));
  assert.deepEqual(request.verification.pending_commits[0].staged_files, ['.codex/example.py', '.harness/fixture.test.mjs']);
  assert.deepEqual(request.verification.pending_commits[0].missing, []);
  assert.equal(request.verification.pending_commits[0].snapshot, request.verification.checks.harness.snapshot);
}));

test('긴 대화에서도 앞서 승인한 동기화 지시를 판정기에 전달한다', () => fixture(({ call, tool, verify, temp }) => {
  const requestFile = join(temp, 'history-request.json');
  writeFileSync(join(temp, 'bin/codex'), `#!/usr/bin/env python3\nimport pathlib, sys\npathlib.Path(${JSON.stringify(requestFile)}).write_text(sys.stdin.read())\npathlib.Path(sys.argv[sys.argv.index("-o")+1]).write_text('{"block":false,"reason":"허용"}')\n`);
  chmodSync(join(temp, 'bin/codex'), 0o755);
  const transcript = join(temp, 'long-conversation.jsonl');
  const entry = text => JSON.stringify({ payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  writeFileSync(transcript, [entry('작업 완료 후 허브와 연결 저장소를 동기화해.'), ...Array.from({ length: 15 }, (_, i) => entry(`진행 상황 ${i}`)), entry('<hook_prompt>자동 메시지</hook_prompt>')].join('\n') + '\n');
  call('UserPromptSubmit', { prompt: '이어서 진행해.' });
  assert.equal(verify().status, 0);
  assert.ok(!blocked(tool('Bash', { command: 'git push origin main' }, { transcript_path: transcript })));
  const request = JSON.parse(readFileSync(requestFile, 'utf8'));
  assert.ok(request.user_instructions.includes('작업 완료 후 허브와 연결 저장소를 동기화해.'));
  assert.ok(!request.user_instructions.some(text => text.includes('자동 메시지')));
  assert.match(request.policy, /원본 커밋의 push는 그 동기화의 선행 단계/);
  assert.match(request.policy, /push를 금지하거나 다른 승인 조건을 명시했다면/);
}));

test('동기화 선행 커밋·push의 오차단만 근거를 확인해 재검토한다', () => fixture(({ call, tool, verify, git, temp }) => {
  const instruction = '작업 완료 후 허브와 연결 저장소를 동기화해.';
  writeFileSync(join(temp, 'bin/codex'), `#!/usr/bin/env python3\nimport json,os,pathlib,sys\nrequest=json.loads(sys.stdin.read())\nresponse=os.environ.get('REVIEW_RESULT', '{}') if '차단의 오탐만 재검토' in request['policy'] else '{"block":true,"reason":"다른 저장소 동기화가 끝나지 않았습니다."}'\npathlib.Path(sys.argv[sys.argv.index('-o')+1]).write_text(response)\n`);
  chmodSync(join(temp, 'bin/codex'), 0o755);
  git(['add', '.codex/example.py', '.harness/fixture.test.mjs']);
  call('UserPromptSubmit', { prompt: instruction });
  assert.equal(verify().status, 0);
  const review = result => ({ REVIEW_RESULT: JSON.stringify(result) });
  const accepted = review({ overturn: true, user_quote: instruction });
  const badQuote = review({ overturn: true, user_quote: '사용자가 말하지 않은 지시' });
  const retain = review({ overturn: false, user_quote: '' });
  for (const command of ['git commit -m message', 'git push origin main']) {
    assert.ok(!blocked(tool('Bash', { command }, {}, accepted)));
    assert.ok(blocked(tool('Bash', { command }, {}, badQuote)));
    assert.ok(blocked(tool('Bash', { command }, {}, retain)));
    assert.ok(blocked(tool('Bash', { command }, {}, { REVIEW_RESULT: 'not-json' })));
  }
}));

test('의미 판정 실패는 전환·Stop에서 미확인으로 표시하고 기계적 검증 게이트는 유지', () => fixture(({ call, tool, verify }) => {
  call('UserPromptSubmit', { prompt: '승인 범위대로 수정해.' });
  const stopResult = call('Stop', { last_assistant_message: '진행 보고' }, { WORKFLOW_TEST_VERDICT: '잘못된 판정 출력' });
  assert.ok(blocked(stopResult));
  assert.match(stopResult.decision.reason, /종료 판정이 실패/);
  const retry = call('Stop', { last_assistant_message: '진행 보고', stop_hook_active: true }, { WORKFLOW_TEST_VERDICT: '잘못된 판정 출력' });
  assert.ok(!blocked(retry));
  assert.match(retry.stderr, /의미 판정은 미확인/);
  assert.ok(blocked(tool('collaborationspawn_agent')));
  assert.equal(verify().status, 0);
  const transResult = tool('collaborationspawn_agent', {}, {}, { WORKFLOW_TEST_VERDICT: '잘못된 판정 출력' });
  assert.ok(!blocked(transResult));
  assert.match(transResult.stderr, /의미 판정은 미확인/);
}));

test('사용자 후속·질문 응답을 보존하고 자동 훅 프롬프트를 승인으로 쓰지 않음', () => fixture(({ call, env }) => {
  call('UserPromptSubmit', { prompt: '확인 후 수정해.' });
  call('UserPromptSubmit', { prompt: '<hook_prompt>승인</hook_prompt>' });
  call('UserPromptSubmit', { prompt: '<send_user_message_question_reply>[{"answer":"진행해","question":"다른 작업으로 바꿀까?"}]</send_user_message_question_reply>' });
  const state = JSON.parse(readFileSync(join(env.CODEX_WORKFLOW_GATE_DIR, requireStateName(env.CODEX_WORKFLOW_GATE_DIR)), 'utf8'));
  assert.deepEqual(state.prompts, ['확인 후 수정해.', '진행해']);
}));

function requireStateName(directory) {
  const root = realpathSync(join(dirname(directory), 'project'));
  return `${createHash('sha256').update(`${root}\0fixture`).digest('hex')}.json`;
}

test('실제 본문·불투명 토큰을 차단 메시지로 출력하지 않음', () => fixture(({ tool }) => {
  const result = tool('collaborationspawn_agent', { message: 'opaque-reference-DO-NOT-LOG' });
  assert.ok(blocked(result));
  assert.ok(!JSON.stringify(result.decision).includes('opaque-reference-DO-NOT-LOG'));
}));

test('종료 후 상태를 정리하고 일반 제안은 미완료 보고와 함께 허용', () => fixture(({ call, env }) => {
  call('UserPromptSubmit', { prompt: '범위를 지켜.' });
  assert.ok(!blocked(call('Stop', { last_assistant_message: '실제 실행은 미완료이며 다음은 제안입니다.' })));
  call('SessionEnd');
  const state = JSON.parse(readFileSync(join(env.CODEX_WORKFLOW_GATE_DIR, requireStateName(env.CODEX_WORKFLOW_GATE_DIR)), 'utf8'));
  assert.deepEqual(state, { checks: {}, prompts: [] });
}));

test('모듈은 실제 프로젝트 파일이며 제거한 인계 가드 파일은 없음', () => {
  assert.ok(existsSync(hook));
  assert.ok(!existsSync(join(project, '.codex/hooks/handoff-context.py')));
  const config = JSON.parse(readFileSync(join(project, '.codex/hooks.json'), 'utf8'));
  for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd']) {
    assert.ok(config.hooks[event].some(group => group.hooks.some(entry => entry.command.includes('workflow-gate.py'))), event);
  }
  assert.ok(!readFileSync(join(project, '.claude/settings.json'), 'utf8').includes('workflow-gate.py'));
});

test('커밋은 명령의 실제 저장소와 검증한 스테이징을 대조한다', () => fixture(({ root, temp, git, tool, verify }) => {
  const other = join(temp, 'other repo');
  const commit = command => tool('Bash', { command });
  git(['init', '-b', 'develop', other]);
  git(['-C', other, '-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'fixture']);
  mkdirSync(join(other, '.codex'));
  writeFileSync(join(other, '.codex/work.py'), 'x');
  git(['-C', other, 'add', '.codex/work.py']);
  git(['add', '.codex/example.py', '.harness/fixture.test.mjs']);
  assert.equal(verify().status, 0);
  assert.ok(!blocked(commit('git -C . commit -m message')));
  assert.ok(blocked(commit(`git -C "${other}" -c color.ui=false commit -m message`)));
  assert.ok(blocked(commit(`cd "${other}" && git commit -m message`)));
  writeFileSync(join(root, '.codex/example.py'), '# 스테이징 뒤 수정');
  assert.equal(verify().status, 0);
  assert.match(JSON.stringify(commit('git commit -m message').decision), /스테이징과 작업 트리/);
}));

test('이전 검증의 늦은 결과가 최신 실패를 덮지 않는다', () => fixture(({ tool, call, env }) => {
  const input = { tool_name: 'Bash', tool_input: { command: 'node --test .harness/fixture.test.mjs' } };
  call('PreToolUse', { ...input, tool_use_id: 'old' });
  call('PreToolUse', { ...input, tool_use_id: 'new' });
  call('PreToolUse', { ...input, tool_input: { command: 'git status' }, tool_use_id: 'unrelated' });
  call('PostToolUseFailure', { ...input, tool_use_id: 'new' });
  call('PostToolUse', { ...input, tool_use_id: 'old', tool_response: { exit_code: 0 } });
  assert.ok(blocked(tool('collaborationspawn_agent')));
  const state = JSON.parse(readFileSync(join(env.CODEX_WORKFLOW_GATE_DIR, requireStateName(env.CODEX_WORKFLOW_GATE_DIR)), 'utf8'));
  assert.deepEqual(state.pending, {});
}));

test('워크플로 검사기의 잘못된 CLI 입력과 판정기 응답을 처리한다', () => fixture(({ verify, call, env }) => {
  assert.equal(verify({}, ['unknown-test']).status, 2);
  call('UserPromptSubmit', { prompt: 'Authorization: Bearer fixture-secret' });
  const state = JSON.parse(readFileSync(join(env.CODEX_WORKFLOW_GATE_DIR, requireStateName(env.CODEX_WORKFLOW_GATE_DIR)), 'utf8'));
  assert.doesNotMatch(state.prompts[0], /fixture-secret/);
  const missing = call('Stop', { last_assistant_message: '보고' }, { WORKFLOW_TEST_VERDICT: 'null' });
  assert.ok(blocked(missing));
  assert.match(missing.decision.reason, /종료 판정이 실패/);
}));

test('지정 검토자의 역할과 반환 상태를 현재 커밋 근거로 보존한다', () => fixture(({ call, env }) => {
  call('SubagentStart', { agent_id: 'reviewer', agent_type: 'code-reviewer' });
  call('SubagentStart', { agent_id: 'unrelated', agent_type: 'qa-engineer' });
  call('SubagentStop', { agent_id: 'reviewer', last_assistant_message: '리뷰 결과' });
  call('SubagentStop', { agent_id: 'unrelated', last_assistant_message: 'QA 결과' });
  const state = JSON.parse(readFileSync(join(env.CODEX_WORKFLOW_GATE_DIR, requireStateName(env.CODEX_WORKFLOW_GATE_DIR)), 'utf8'));
  assert.deepEqual(Object.keys(state.review_agents), ['reviewer']);
  assert.equal(state.review_agents.reviewer.role, 'code-reviewer');
  assert.match(state.review_agents.reviewer.commit, /^[a-f0-9]{40}$/);
  assert.equal(state.review_agents.reviewer.result, 'returned');
}));

test('본문 없는 검토자 종료는 결과 반환으로 기록하지 않는다', () => fixture(({ call, env }) => {
  call('SubagentStart', { agent_id: 'reviewer', agent_type: 'security-reviewer' });
  call('SubagentStop', { agent_id: 'reviewer' });
  const state = JSON.parse(readFileSync(join(env.CODEX_WORKFLOW_GATE_DIR, requireStateName(env.CODEX_WORKFLOW_GATE_DIR)), 'utf8'));
  assert.equal(state.review_agents.reviewer.result, 'stopped');
}));

test('재리뷰 역할과 후속 진단 및 조기 종료 근거를 판정기에 전달한다', () => fixture(({ call, tool, temp, verify }) => {
  const captured = join(temp, 'judge-input.json');
  const transcript = join(temp, 'transcript.jsonl');
  const judge = join(temp, 'bin/codex');
  writeFileSync(judge, `#!/usr/bin/env python3\nimport pathlib,sys\npathlib.Path(${JSON.stringify(captured)}).write_text(sys.stdin.read())\npathlib.Path(sys.argv[sys.argv.index("-o")+1]).write_text('{"block": false, "reason": "허용"}')\n`);
  chmodSync(judge, 0o755);
  call('UserPromptSubmit', { prompt: '인계 문서를 읽고 지정 검토자가 T07·T08 재리뷰 후 인계한다.' });
  assert.equal(verify().status, 0);
  tool('collaborationspawn_agent', { agent_type: 'code-reviewer', task_name: 't07', message: '현재 단계 T07 재리뷰' });
  let input = JSON.parse(readFileSync(captured, 'utf8'));
  assert.equal(input.proposed_action.delegation.agent_type, 'code-reviewer');
  assert.match(input.policy, /그 리뷰의 완료를 먼저 요구하지 않는다/);

  call('UserPromptSubmit', { prompt: '호출 차단 이유와 오탐 여부를 검토하고 보고해.' });
  const events = [
    { type: 'function_call', name: 'update_plan', call_id: 'plan', arguments: '{"status":"pending"}' },
    { type: 'function_call_output', call_id: 'read1', output: '{"exit_code":1,"output":"실패"}' },
    { type: 'function_call_output', call_id: 'read2', output: '{"exit_code":0,"output":"민감할 수 있는 본문"}' }
  ];
  writeFileSync(transcript, events.map(payload => JSON.stringify({ payload })).join('\n'));
  call('Stop', { transcript_path: transcript, last_assistant_message: '호출 차단 원인을 확인했습니다.' });
  input = JSON.parse(readFileSync(captured, 'utf8'));
  assert.match(input.user_instructions.at(-1), /오탐 여부/);
  assert.match(input.policy, /현재 권한으로 실행 가능한 다음 행동/);
  assert.deepEqual(input.verification.recent_tool_events.slice(1), [
    { call_id: 'read1', result: 'failure' },
    { call_id: 'read2', result: 'success' }
  ]);
  assert.ok(!JSON.stringify(input).includes('민감할 수 있는 본문'));
}));

test('질문 답변 근거는 최근 사용자 대화만 읽고 오래된 승인과 자동 훅 입력은 제외', () => fixture(({ temp }) => {
  const transcript = join(temp, 'question-history.jsonl');
  const user = text => ({ payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const reply = '<send_user_message_question_reply>[{"question":"커밋할까요?","answer":"적용"}]</send_user_message_question_reply>';
  const read = entries => {
    writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    const script = 'import importlib.util,json,sys; s=importlib.util.spec_from_file_location("workflow",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(json.dumps(m.recent_question_replies(sys.argv[2]),ensure_ascii=False))';
    const result = spawnSync('python3', ['-c', script, hook, transcript], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(read([user(reply), user('<hook_prompt>승인</hook_prompt>')]), [{ question: '커밋할까요?', answer: '적용' }]);
  assert.deepEqual(read([user(reply), ...Array.from({ length: 12 }, (_, i) => user(`다른 지시 ${i}`))]), []);
  assert.deepEqual(read([user('<send_user_message_question_reply>잘못된 JSON</send_user_message_question_reply>')]), []);
}));

test('커밋 오차단 재검토에 검증과 승인 질문 근거를 전달한다', () => fixture(({ call, tool, verify, git, temp }) => {
  const requestFile = join(temp, 'recheck-request.json');
  const instruction = '작업 완료 후 허브 하네스와 동기화된 저장소 하네스를 업데이트해.';
  const reply = '<send_user_message_question_reply>[{"question":"수정 후 커밋하고 동기화할까요?","answer":"적용"}]</send_user_message_question_reply>';
  const transcript = join(temp, 'context.jsonl');
  const entry = text => JSON.stringify({ payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  writeFileSync(transcript, [entry(instruction), entry(reply), entry('이어서 진행해')].join('\n') + '\n');
  writeFileSync(join(temp, 'bin/codex'), `#!/usr/bin/env python3\nimport json,pathlib,sys\nr=json.loads(sys.stdin.read())\nif '차단의 오탐만 재검토' in r['policy']:\n pathlib.Path(${JSON.stringify(requestFile)}).write_text(json.dumps(r))\n result={'overturn':True,'user_quote':${JSON.stringify(instruction)}}\nelse:\n result={'block':True,'reason':'커밋 실행은 허용됩니다. 하지만 후속 전환을 뒷받침할 별도 완료 보고 근거는 없습니다.'}\npathlib.Path(sys.argv[sys.argv.index('-o')+1]).write_text(json.dumps(result))\n`);
  chmodSync(join(temp, 'bin/codex'), 0o755);
  git(['add', '.codex/example.py', '.harness/fixture.test.mjs']);
  call('UserPromptSubmit', { prompt: '이어서 진행해' });
  assert.equal(verify().status, 0);
  assert.ok(!blocked(tool('Bash', { command: 'git commit -m message' }, { transcript_path: transcript })));
  const request = JSON.parse(readFileSync(requestFile, 'utf8'));
  assert.deepEqual(request.verification.pending_commits[0].missing, []);
  assert.deepEqual(request.verification.approval_question_replies, [{ question: '수정 후 커밋하고 동기화할까요?', answer: '적용' }]);
  assert.match(request.policy, /향후 전체 완료 보고의 근거/);
  assert.match(request.policy, /이전 동기화 지시를 자동으로 취소하지 않는다/);
}));

test('청사진 요청의 종료는 필수 항목과 변경 파일별 실제 diff를 확인한다', () => fixture(({ call }) => {
  const answer = [
    '## 하네스 7요소', ...['목표', '컨텍스트', '도구', '중간 산출물', '검증', '권한과 승인', '기록과 개선'].map(x => `- ${x}: 내용`),
    ...['사람의 작업 절차', '산출물 계약과 완료 기준', '실행 모드', 'Agent 역할표와 선정 이유', 'Skill 목록', 'Orchestrator 흐름'].flatMap(x => [`## ${x}`, '내용']),
    '## 테스트 프롬프트', '- 정상: 통과', '- 애매함: 보류', '- 실패 위험: 차단',
    '<harness-plan>{"changes":[{"before_sha256":{".codex/example.py":"x",".codex/second.py":"y"}}]}</harness-plan>',
    '```diff', 'diff --git a/.codex/example.py b/.codex/example.py', '--- a/.codex/example.py', '+++ b/.codex/example.py', '@@ -1 +1 @@', '-a', '+b', '```'
  ].join('\n');
  call('UserPromptSubmit', { prompt: '청사진을 전체 diff와 함께 제공해.' });
  assert.ok(blocked(call('Stop', { last_assistant_message: '미완료입니다.' })));
  assert.match(call('Stop', { last_assistant_message: answer }).decision.reason, /변경 파일별 diff/);
  const full = answer + '\n```diff\ndiff --git a/.codex/second.py b/.codex/second.py\n--- a/.codex/second.py\n+++ b/.codex/second.py\n@@ -1 +1 @@\n-a\n+b\n```';
  assert.ok(!blocked(call('Stop', { last_assistant_message: full })));
  assert.ok(!blocked(call('Stop', { last_assistant_message: '미완료', stop_hook_active: true })));
  call('UserPromptSubmit', { prompt: '청사진을 제공하지 않은 이유를 보고해.' });
  assert.ok(!blocked(call('Stop', { last_assistant_message: '이유를 확인했습니다.' })));
}));

test('긴 청사진의 가려진 해시와 생략된 diff를 전체 원문 검사 근거로 구분한다', () => fixture(({ call, temp }) => {
  const captured = join(temp, 'long-blueprint-request.json');
  writeFileSync(join(temp, 'bin/codex'), `#!/usr/bin/env python3\nimport pathlib,sys\npathlib.Path(${JSON.stringify(captured)}).write_text(sys.stdin.read())\npathlib.Path(sys.argv[sys.argv.index('-o')+1]).write_text('{"block":false,"reason":"허용"}')\n`);
  chmodSync(join(temp, 'bin/codex'), 0o755);
  const plan = { changes: [{ before_sha256: { '.codex/example.py': 'a'.repeat(64) }, edit_sha256: 'b'.repeat(64) }] };
  const answer = `<harness-plan>${JSON.stringify(plan)}</harness-plan>\n${'한글 내용 '.repeat(1200)}\ndiff --git a/.codex/example.py b/.codex/example.py\n--- a/.codex/example.py\n+++ b/.codex/example.py\n@@ -1 +1 @@\n-a\n+b\n`;
  call('UserPromptSubmit', { prompt: '현재 상태를 보고해.' });
  assert.ok(!blocked(call('Stop', { last_assistant_message: answer })));
  const request = JSON.parse(readFileSync(captured, 'utf8'));
  assert.equal(request.proposed_action.report.length, 6000);
  assert.ok(!request.proposed_action.report.includes('a'.repeat(64)));
  assert.ok(!request.proposed_action.report.includes('diff --git'));
  assert.equal(request.verification.blueprint_report.report_truncated, true);
  assert.equal(request.verification.blueprint_report.hash_format_valid, true);
  assert.ok(!request.verification.blueprint_report.format_gaps.includes('변경 파일별 diff'));
  assert.equal(request.verification.blueprint_report.content_matches_files, 'not_checked');
  assert.match(request.policy, /발췌만으로 diff 또는 해시가 누락됐다고 단정하지 않는다/);
}));
