// Antigravity(Gemini) 훅 어댑터 회귀 테스트
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { editedFiles } from './auto-format.mjs';

const H = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ADAPTER = join(H, '.agents/hooks/antigravity-hook-adapter.mjs');

function runAdapter(event, hookName, payload, extraEnv = {}) {
	const result = spawnSync('node', [ADAPTER, event, hookName], {
		input: JSON.stringify(payload),
		encoding: 'utf8',
		env: { ...process.env, CLAUDE_PROJECT_DIR: H, ...extraEnv }
	});

	assert.equal(result.status, 0, result.stderr);

	return JSON.parse(result.stdout);
}

test('Antigravity PreToolUse run_command에서 일반 명령은 허용함', () => {
	const out = runAdapter('pre-tool-bash', 'block-attribution-trailers', {
		toolCall: {
			id: 'call-1',
			name: 'run_command',
			args: { CommandLine: 'git status' }
		},
		cwd: H
	});

	assert.equal(out.decision, 'allow');
});

test('Antigravity PreToolUse run_command에서 Co-Authored-By 커밋을 차단함', () => {
	const out = runAdapter('pre-tool-bash', 'block-attribution-trailers', {
		toolCall: {
			id: 'call-2',
			name: 'run_command',
			args: {
				CommandLine:
					'git commit -m "feat: add feature\n\nCo-Authored-By: Claude <noreply@anthropic.com>"'
			}
		},
		cwd: H
	});

	assert.equal(out.decision, 'deny');
	assert.ok(out.reason);
});

test('Antigravity PreToolUse edit_file에서 소스 내 엠대시를 차단함', () => {
	const out = runAdapter('pre-tool-edit', 'block-em-dash-in-source', {
		toolCall: {
			id: 'call-3',
			name: 'edit_file',
			args: {
				Path: join(H, 'src/example.ts'),
				Target: 'const a = 1;',
				Replacement: 'const a = 1; // 설명 — 엠대시'
			}
		},
		cwd: H
	});

	assert.equal(out.decision, 'deny');
	assert.ok(out.reason);
});

test('Antigravity Stop에서 continuationActive가 true이면 무한 루프 방지를 위해 허용함', () => {
	const out = runAdapter('stop', 'require-korean-response', {
		continuationActive: true,
		lastAssistantMessage: 'All English response without Korean',
		cwd: H
	});

	assert.equal(out.decision, 'allow');
});

test('Antigravity Stop에서 transcript의 영문 전용 응답을 continue로 전환함', () => {
	const dir = mkdtempSync(join(tmpdir(), 'agy-stop-'));

	try {
		const transcript = join(dir, 'transcript.jsonl');

		writeFileSync(
			transcript,
			`${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'This response is written only in English without any Korean characters at all.' })}\n`
		);

		const out = runAdapter('stop', 'require-korean-response', {
			continuationActive: false,
			transcriptPath: transcript,
			cwd: H
		});

		assert.equal(out.decision, 'continue');
		assert.ok(out.reason);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('auto-format editedFiles가 Antigravity edit_file·write_file 경로를 추출함', () => {
	assert.deepEqual(
		editedFiles({
			toolCall: { name: 'edit_file', args: { Path: '/tmp/a.ts' } }
		}),
		['/tmp/a.ts']
	);
	assert.deepEqual(
		editedFiles({
			toolCall: { name: 'write_file', args: { Path: '/tmp/b.tsx' } }
		}),
		['/tmp/b.tsx']
	);
	assert.deepEqual(
		editedFiles({
			toolCall: { name: 'read_file', args: { Path: '/tmp/c.ts' } }
		}),
		[]
	);
});

const firstRole = readdirSync(join(H, '.agents/agents'))
	.filter(file => file.endsWith('.md'))
	.map(file => file.slice(0, -3))
	.sort()[0];

const firstRoleModel = readFileSync(join(H, `.agents/agents/${firstRole}.md`), 'utf8')
	.split(/^---$/m)[1]
	.match(/^swarm_model:\s*(\S+)\s*$/m)[1];

test('Antigravity PreToolUse swarm에서 add 외 action 호출은 허용함', () => {
	const out = runAdapter('pre-tool-swarm', 'verify-swarm-role', {
		toolCall: {
			id: 'call-swarm-1',
			name: 'swarm',
			args: { action: 'status' }
		},
		cwd: H
	});

	assert.equal(out.decision, 'allow');
});

test('Antigravity PreToolUse swarm에서 등록되지 않은 보조 워커 스폰은 허용함', () => {
	const out = runAdapter('pre-tool-swarm', 'verify-swarm-role', {
		toolCall: {
			id: 'call-swarm-2',
			name: 'swarm',
			args: {
				action: 'add',
				name: 'helper-worker',
				model: 'gemini-4-hydrogen-medium',
				brief: '보조 탐색 수행'
			}
		},
		cwd: H
	});

	assert.equal(out.decision, 'allow');
});

test('Antigravity PreToolUse swarm에서 역할 명세 경로가 빠지면 차단함', () => {
	const out = runAdapter('pre-tool-swarm', 'verify-swarm-role', {
		toolCall: {
			id: 'call-swarm-3',
			name: 'swarm',
			args: {
				action: 'add',
				name: firstRole,
				model: firstRoleModel,
				brief: '명세 참조 없이 작업 수행'
			}
		},
		cwd: H
	});

	assert.equal(out.decision, 'deny');
	assert.match(out.reason, new RegExp(`\\.agents/agents/${firstRole}\\.md`));
});

test('Antigravity PreToolUse swarm에서 모델이 swarm_model과 다르면 차단함', () => {
	const out = runAdapter('pre-tool-swarm', 'verify-swarm-role', {
		toolCall: {
			id: 'call-swarm-4',
			name: 'swarm',
			args: {
				action: 'add',
				name: firstRole,
				model: 'gemini-4-neon-high',
				brief: `.agents/agents/${firstRole}.md 를 먼저 읽고 작업하라.`
			}
		},
		cwd: H
	});

	assert.equal(out.decision, 'deny');
	assert.match(out.reason, new RegExp(firstRoleModel));
});

test('Antigravity PreToolUse swarm에서 명세 경로와 swarm_model이 일치하면 허용함', () => {
	for (const workerName of [firstRole, `${firstRole}-1`]) {
		const out = runAdapter('pre-tool-swarm', 'verify-swarm-role', {
			toolCall: {
				id: 'call-swarm-5',
				name: 'swarm',
				args: {
					action: 'add',
					name: workerName,
					model: firstRoleModel,
					brief: `작업 전 반드시 .agents/agents/${firstRole}.md 명세를 읽고 지시를 따르라.`
				}
			},
			cwd: H
		});

		assert.equal(out.decision, 'allow');
	}
});

test('Antigravity PreToolUse invoke_subagent에서 swarm_model이 있는 팀 역할 호출은 차단함', () => {
	const out = runAdapter('pre-tool-subagent', 'enforce-swarm-for-team-roles', {
		toolCall: {
			id: 'call-subagent-1',
			name: 'invoke_subagent',
			args: {
				TypeName: firstRole,
				Role: 'Team Worker',
				Prompt: '작업 수행'
			}
		},
		cwd: H
	});

	assert.equal(out.decision, 'deny');
	assert.match(out.reason, /swarm\(action: "add"/);
	assert.match(out.reason, new RegExp(firstRoleModel));
});

test('Antigravity PreToolUse invoke_subagent에서 일반 서브에이전트(research) 호출은 허용함', () => {
	const out = runAdapter('pre-tool-subagent', 'enforce-swarm-for-team-roles', {
		toolCall: {
			id: 'call-subagent-2',
			name: 'invoke_subagent',
			args: {
				TypeName: 'research',
				Role: 'Codebase Researcher',
				Prompt: '코드 조사'
			}
		},
		cwd: H
	});

	assert.equal(out.decision, 'allow');
});

test('Antigravity PreToolUse edit_file에서 승인된 harness-plan 청사진이 있으면 하네스 파일 편집을 허용함', () => {
	const project = mkdtempSync(join(tmpdir(), 'agy-approval-'));

	try {
		mkdirSync(join(project, '.harness'), { recursive: true });
		mkdirSync(join(project, '.claude/hooks'), { recursive: true });
		mkdirSync(join(project, '.agents/agents'), { recursive: true });
		mkdirSync(join(project, 'bin'), { recursive: true });

		writeFileSync(join(project, '.harness/paths'), '.agents/\n.claude/hooks/\n');
		writeFileSync(join(project, '.harness/bash_write_targets.py'), readFileSync(join(H, '.harness/bash_write_targets.py')));
		writeFileSync(
			join(project, '.harness/harness_edit_approval.py'),
			readFileSync(join(H, '.harness/harness_edit_approval.py'))
		);
		writeFileSync(
			join(project, '.harness/judge_command.py'),
			readFileSync(join(H, '.harness/judge_command.py'))
		);

		const hookPath = join(project, '.claude/hooks/require-harness-lab-before-harness-edit.sh');

		writeFileSync(
			hookPath,
			readFileSync(join(H, '.claude/hooks/require-harness-lab-before-harness-edit.sh'))
		);
		chmodSync(hookPath, 0o755);

		const targetRel = '.agents/agents/sample.md';
		const targetFile = join(project, targetRel);

		writeFileSync(targetFile, 'old\n');

		// Antigravity 어댑터는 HARNESS_RUNTIME=antigravity를 넘겨 agy 판정기만 사용
		const claudeMock = join(project, 'bin/agy');

		writeFileSync(
			claudeMock,
			`#!/usr/bin/env python3
import json, sys
request = json.loads(sys.argv[sys.argv.index("-p") + 1])
text = request["user_reply"].strip()
if text == "승인":
    decision = "approve"
elif text == "승인 취소":
    decision = "revoke"
else:
    decision = "unclear"
print(json.dumps({"decision": decision, "evidence": text}, ensure_ascii=False))
`
		);
		chmodSync(claudeMock, 0o755);
		for (const fallback of ['codex', 'claude']) {
			const stub = join(project, 'bin', fallback);

			writeFileSync(stub, '#!/bin/sh\nexit 1\n');
			chmodSync(stub, 0o755);
		}

		const beforeSha = createHash('sha256').update('old\n').digest('hex');

		const editPayload = {
			input: {
				file_path: targetFile,
				new_string: 'new\n',
				old_string: 'old\n'
			},
			tool: 'Edit'
		};

		const editSha = createHash('sha256').update(JSON.stringify(editPayload)).digest('hex');

		const plan = {
			id: 'agy-plan',
			skill: 'harness-lab',
			root: project,
			changes: [{ before_sha256: { [targetRel]: beforeSha }, edit_sha256: editSha }]
		};

		const planEntry = {
			type: 'PLANNER_RESPONSE',
			content: `<harness-plan>${JSON.stringify(plan)}</harness-plan>`
		};

		const approveEntry = {
			type: 'USER_INPUT',
			content:
				'<USER_REQUEST>\n승인\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026-11-19\n</ADDITIONAL_METADATA>'
		};

		const revokeEntry = {
			type: 'USER_INPUT',
			content: '<USER_REQUEST>\n승인 취소\n</USER_REQUEST>'
		};

		const transcript = join(project, 'transcript.jsonl');
		const fullTranscript = join(project, 'transcript_full.jsonl');

		const editEnv = {
			CLAUDE_PROJECT_DIR: project,
			PATH: `${join(project, 'bin')}:${process.env.PATH}`
		};

		const editCall = transcriptPath =>
			runAdapter(
				'pre-tool-edit',
				'require-harness-lab-before-harness-edit',
				{
					toolCall: {
						id: 'call-edit-1',
						name: 'edit_file',
						args: {
							Path: targetFile,
							Target: 'old\n',
							Replacement: 'new\n'
						}
					},
					transcriptPath,
					cwd: project
				},
				editEnv
			);

		writeFileSync(transcript, `${JSON.stringify(planEntry)}\n`);
		assert.equal(editCall(transcript).decision, 'deny');

		// run_command는 pre-tool-bash로 같은 훅을 거치고, 실행 스크립트 경로는 쓰기 대상으로 보지 않음
		const bashCall = command =>
			runAdapter(
				'pre-tool-bash',
				'require-harness-lab-before-harness-edit',
				{
					toolCall: { id: 'call-bash-1', name: 'run_command', args: { CommandLine: command } },
					transcriptPath: transcript,
					cwd: project
				},
				editEnv
			).decision;

		assert.equal(bashCall(`node .agents/run.mjs > ${targetRel}`), 'deny');
		assert.equal(bashCall('node .agents/run.mjs > out.log'), 'allow');

		writeFileSync(transcript, `${JSON.stringify(planEntry)}\n${JSON.stringify(approveEntry)}\n`);
		assert.equal(editCall(transcript).decision, 'allow');

		writeFileSync(
			transcript,
			`${JSON.stringify(planEntry)}\n${JSON.stringify(approveEntry)}\n${JSON.stringify(revokeEntry)}\n`
		);
		assert.equal(editCall(transcript).decision, 'deny');

		writeFileSync(
			transcript,
			`${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'truncated', truncated_fields: ['content'] })}\n`
		);
		writeFileSync(
			fullTranscript,
			`${JSON.stringify(planEntry)}\n${JSON.stringify(approveEntry)}\n`
		);
		assert.equal(editCall(transcript).decision, 'allow');
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

// Antigravity transcript(USER_INPUT·PLANNER_RESPONSE·GENERIC) 표본으로 공용 질문 훅을 어댑터 경유로 실행
function withAgyTranscript(rows, run) {
	const dir = mkdtempSync(join(tmpdir(), 'agy-hooks-'));

	try {
		const transcript = join(dir, 'transcript_full.jsonl');

		writeFileSync(transcript, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);

		return run(transcript, dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const agyUser = text => ({
	type: 'USER_INPUT',
	content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>`
});

const agyReply = text => ({ type: 'PLANNER_RESPONSE', content: text });

const agyEdit = transcriptPath => ({
	toolCall: {
		id: 'e1',
		name: 'edit_file',
		args: { Path: join(H, 'a.md'), Target: 'a', Replacement: 'b' }
	},
	transcriptPath,
	cwd: H
});

const agyStop = transcriptPath => ({
	continuationActive: false,
	lastAssistantMessage: '수정했습니다.',
	transcriptPath,
	cwd: H
});

test('Antigravity 질문 응답 훅이 USER_INPUT 질문을 agy 런타임 판정기에 넘기고 미답변이면 턴 종료를 막음', () => {
	withAgyTranscript([agyUser('이거 왜 막힘?')], (transcript, dir) => {
		const judge = join(dir, 'judge.sh');
		const captured = join(dir, 'captured.txt');

		writeFileSync(
			judge,
			`#!/bin/sh\necho "$HARNESS_RUNTIME" >"${captured}"\ncat >>"${captured}"\necho '{"unanswered": "이거 왜 막힘?"}'\n`
		);
		chmodSync(judge, 0o755);

		const out = runAdapter('stop', 'require-answer-before-edit', agyStop(transcript), {
			STOP_JUDGE_BIN: judge,
			TMPDIR: dir
		});

		const prompt = readFileSync(captured, 'utf8');

		assert.equal(out.decision, 'continue');
		assert.ok(prompt.startsWith('antigravity\n'));
		assert.ok(prompt.includes('이거 왜 막힘?'));
		assert.ok(!prompt.includes('ADDITIONAL_METADATA'));
	});
	// 응답 텍스트(PLANNER_RESPONSE.content)가 판정기 입력에 들어감
	withAgyTranscript(
		[agyUser('이거 왜 막힘?'), agyReply('리다이렉트 정규식 오탐입니다.')],
		(transcript, dir) => {
			const judge = join(dir, 'judge.sh');
			const captured = join(dir, 'captured.txt');

			writeFileSync(judge, `#!/bin/sh\ncat >"${captured}"\necho '{"unanswered": null}'\n`);
			chmodSync(judge, 0o755);

			const out = runAdapter('stop', 'require-answer-before-edit', agyStop(transcript), {
				STOP_JUDGE_BIN: judge,
				TMPDIR: dir
			});

			assert.notEqual(out.decision, 'continue');
			assert.ok(readFileSync(captured, 'utf8').includes('리다이렉트 정규식 오탐입니다.'));
		}
	);
});

test('Antigravity best practice 출처 훅이 search_web 조회 전에는 막고 조회 뒤에는 허용함', () => {
	const ask = agyUser('best practice대로 판단해서 적용해');

	withAgyTranscript([ask], transcript => {
		assert.equal(
			runAdapter('pre-tool-edit', 'require-source-before-best-practice-edit', agyEdit(transcript))
				.decision,
			'deny'
		);
	});
	withAgyTranscript(
		[ask, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'search_web', args: { query: 'x' } }] }],
		transcript => {
			assert.equal(
				runAdapter('pre-tool-edit', 'require-source-before-best-practice-edit', agyEdit(transcript))
					.decision,
				'allow'
			);
		}
	);
});

test('Antigravity 재질문 훅이 ask_question 직접 입력 질문 뒤 수정·재질문을 막고 선택지 답과 새 메시지 뒤에는 허용함', () => {
	const questions = [
		{ question: '높이?', options: ['(Recommended) 고정', '부모'], is_multi_select: false }
	];

	const asked = [
		agyUser('나머지 질문해'),
		{ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'ask_question', args: { questions } }] }
	];

	const answer = text => ({
		type: 'GENERIC',
		content: `Created At: x\nCompleted At: x\nA1: ${text}`
	});

	const askCall = transcriptPath => ({
		toolCall: { id: 'q1', name: 'ask_question', args: { questions } },
		transcriptPath,
		cwd: H
	});

	withAgyTranscript([...asked, answer('레퍼런스는 어떻게 되어있음?')], transcript => {
		assert.equal(
			runAdapter('pre-tool-edit', 'block-reask-after-free-text-answer', agyEdit(transcript))
				.decision,
			'deny'
		);
		assert.equal(
			runAdapter('pre-tool-ask', 'block-reask-after-free-text-answer', askCall(transcript))
				.decision,
			'deny'
		);
	});
	withAgyTranscript([...asked, answer('(Recommended) 고정')], transcript => {
		assert.equal(
			runAdapter('pre-tool-edit', 'block-reask-after-free-text-answer', agyEdit(transcript))
				.decision,
			'allow'
		);
	});
	withAgyTranscript([...asked, answer('왜 고정임?'), agyUser('ㄱㄱ')], transcript => {
		assert.equal(
			runAdapter('pre-tool-edit', 'block-reask-after-free-text-answer', agyEdit(transcript))
				.decision,
			'allow'
		);
	});
});

test('Antigravity best practice 질문은 원문을 열고 링크를 적기 전에 stop에서 막음', () => {
	const ask = agyUser('이게 best practice임?');
	const url = 'https://docs.example.com/guide';

	const call = (name, args) => ({ type: 'PLANNER_RESPONSE', tool_calls: [{ name, args }] });

	const decide = entries =>
		withAgyTranscript(entries, (transcript, dir) => {
			const judge = join(dir, 'judge.sh');

			writeFileSync(judge, '#!/bin/sh\ncat >/dev/null\necho \'{"ask": true}\'\n');
			chmodSync(judge, 0o755);

			return runAdapter(
				'stop',
				'require-source-before-best-practice-edit',
				{ ...agyStop(transcript), lastAssistantMessage: `아니요. ${url}` },
				{ STOP_JUDGE_BIN: judge, TMPDIR: dir }
			).decision;
		});

	assert.equal(decide([ask, call('search_web', { query: 'x' })]), 'continue');
	assert.equal(decide([ask, call('read_url_content', { Url: url })]), 'allow');
});

test('Antigravity hooks.json이 Antigravity 적용 훅을 모두 등록하고 어댑터가 실행할 스크립트가 있음', () => {
	const config = JSON.parse(readFileSync(join(H, '.agents/hooks.json'), 'utf8'))['harness-guards'];
	const commands = JSON.stringify(config);

	for (const hook of [
		'require-why-explanation',
		'require-status-verification',
		'require-single-best-practice',
		'require-answer-before-edit',
		'require-source-before-best-practice-edit',
		'block-reask-after-free-text-answer',
		'require-blueprint-before-harness-approval',
		'block-implementer-new-tests',
		'confirm-edit-on-report-request',
		'enforce-swarm-for-team-roles',
		'require-ask-tool-for-decisions',
		'verify-swarm-role'
	]) {
		assert.ok(commands.includes(hook), hook);
	}

	assert.ok(
		Array.isArray(config.PreInvocation) &&
			config.PreInvocation.some(({ command }) => command.includes('pre-invocation'))
	);

	assert.ok(
		config.PreToolUse.some(
			({ matcher, hooks }) =>
				matcher === 'ask_question' && hooks.some(({ command }) => command.includes('pre-tool-ask'))
		)
	);
	assert.ok(
		config.PreToolUse.some(
			({ matcher, hooks }) =>
				matcher === 'invoke_subagent' &&
				hooks.some(({ command }) => command.includes('pre-tool-subagent'))
		)
	);
});

test('Antigravity 질문 응답 훅이 pre-tool-bash·pre-tool-ask에서는 판정하지 않고 stop에서만 막음', () => {
	withAgyTranscript([agyUser('왜 이 경로를 씀?')], (transcript, dir) => {
		const judge = join(dir, 'judge.sh');

		writeFileSync(judge, '#!/bin/sh\ncat >/dev/null\necho \'{"unanswered": "왜 이 경로를 씀?"}\'\n');
		chmodSync(judge, 0o755);

		const env = { STOP_JUDGE_BIN: judge, TMPDIR: dir };

		assert.equal(
			runAdapter(
				'pre-tool-bash',
				'require-answer-before-edit',
				{
					toolCall: { id: 'b1', name: 'run_command', args: { CommandLine: 'git status' } },
					transcriptPath: transcript,
					cwd: H
				},
				env
			).decision,
			'allow'
		);
		assert.equal(
			runAdapter(
				'pre-tool-bash',
				'require-answer-before-edit',
				{
					toolCall: { id: 'b2', name: 'run_command', args: { CommandLine: 'echo x > a.md' } },
					transcriptPath: transcript,
					cwd: H
				},
				env
			).decision,
			'allow'
		);
		assert.equal(
			runAdapter(
				'pre-tool-ask',
				'require-answer-before-edit',
				{
					conversationId: 'conv-ask',
					toolCall: {
						id: 'q1',
						name: 'ask_question',
						args: { questions: [{ question: '진행?', options: ['예'] }] }
					},
					transcriptPath: transcript,
					cwd: H
				},
				env
			).decision,
			'allow'
		);
		assert.equal(
			runAdapter(
				'stop',
				'require-answer-before-edit',
				{
					continuationActive: false,
					lastAssistantMessage: '수정했습니다.',
					transcriptPath: transcript,
					cwd: H
				},
				env
			).decision,
			'continue'
		);
	});
});

test('Antigravity 재질문 훅이 네임스페이스 ask_question·서브에이전트·스웜·Stop 미루기를 차단하고 허용 케이스를 통과시킴', () => {
	const questions = [
		{ question: '높이?', options: ['(Recommended) 고정', '부모'], is_multi_select: false }
	];

	const asked = [
		agyUser('나머지 질문해'),
		{
			type: 'PLANNER_RESPONSE',
			tool_calls: [{ name: 'default_api:ask_question', args: { questions } }]
		}
	];

	const answer = text => ({
		type: 'GENERIC',
		content: `Created At: x\nCompleted At: x\nA1: ${text}`
	});

	withAgyTranscript([...asked, answer('레퍼런스는 확인함?')], transcript => {
		assert.equal(
			runAdapter('pre-tool-subagent', 'block-reask-after-free-text-answer', {
				toolCall: { id: 's1', name: 'invoke_subagent', args: { TypeName: 'research' } },
				transcriptPath: transcript,
				cwd: H
			}).decision,
			'deny'
		);
		assert.equal(
			runAdapter('pre-tool-swarm', 'block-reask-after-free-text-answer', {
				toolCall: { id: 'sw1', name: 'swarm', args: { action: 'add', name: 'helper' } },
				transcriptPath: transcript,
				cwd: H
			}).decision,
			'deny'
		);
	});

	withAgyTranscript([agyUser('나머지 진행해')], transcript => {
		assert.equal(
			runAdapter('stop', 'block-reask-after-free-text-answer', {
				continuationActive: false,
				lastAssistantMessage: '남은 결정은 다음 메시지 후 질문 창으로 묻겠습니다.',
				transcriptPath: transcript,
				cwd: H
			}).decision,
			'continue'
		);
		assert.equal(
			runAdapter('stop', 'block-reask-after-free-text-answer', {
				continuationActive: false,
				lastAssistantMessage: '작업을 완료했습니다.',
				transcriptPath: transcript,
				cwd: H
			}).decision,
			'allow'
		);
	});
});

test('Antigravity best practice 출처 훅이 pre-tool-bash 쓰기 명령도 조회 전 차단하고 읽기 명령은 허용함', () => {
	const ask = agyUser('best practice대로 판단해서 처리해');

	withAgyTranscript([ask], transcript => {
		assert.equal(
			runAdapter('pre-tool-bash', 'require-source-before-best-practice-edit', {
				toolCall: { id: 'b1', name: 'run_command', args: { CommandLine: 'git status' } },
				transcriptPath: transcript,
				cwd: H
			}).decision,
			'allow'
		);
		assert.equal(
			runAdapter('pre-tool-bash', 'require-source-before-best-practice-edit', {
				toolCall: { id: 'b2', name: 'run_command', args: { CommandLine: 'echo x > a.md' } },
				transcriptPath: transcript,
				cwd: H
			}).decision,
			'deny'
		);
	});
});

test('Antigravity 청사진 질문 훅이 harness-lab 흐름에서 청사진 없는 승인 질문을 막고 전문·참조가 있으면 허용함', () => {
	const skillRead = {
		type: 'PLANNER_RESPONSE',
		tool_calls: [
			{ name: 'read_file', args: { Path: join(H, '.agents/skills/harness-lab/SKILL.md') } }
		]
	};

	const approvalAsk = (
		transcriptPath,
		question = '이 청사진을 적용할까요?',
		options = ['(Recommended) 승인', '수정']
	) =>
		runAdapter('pre-tool-ask', 'require-blueprint-before-harness-approval', {
			toolCall: {
				id: 'ask-bp-1',
				name: 'ask_question',
				args: { questions: [{ question, options }] }
			},
			transcriptPath,
			cwd: H
		});

	withAgyTranscript([agyUser('하네스 고쳐줘'), skillRead, agyUser('진행')], transcript => {
		assert.equal(approvalAsk(transcript).decision, 'deny');
		assert.equal(approvalAsk(transcript, '범위를 확인해 주세요', ['전체', '일부']).decision, 'allow');
	});

	withAgyTranscript(
		[
			agyUser('하네스 고쳐줘'),
			skillRead,
			agyReply('점검 요약\n<harness-plan>{"skill":"harness-lab","changes":[]}</harness-plan>'),
			agyUser('검토함')
		],
		transcript => {
			assert.equal(approvalAsk(transcript).decision, 'allow');
		}
	);

	withAgyTranscript([agyUser('하네스 고쳐줘'), skillRead, agyUser('진행')], (transcript, dir) => {
		const planFile = join(dir, 'plan.json');
		const content = JSON.stringify({
			changes: [{ before_sha256: { '.agents/hooks.json': 'abc' } }]
		});

		writeFileSync(planFile, content);

		const digest = createHash('sha256').update(content).digest('hex');

		assert.equal(
			approvalAsk(
				transcript,
				`대상: .agents/hooks.json 승인할까요?\n<harness-plan-file path="${planFile}" sha256="${digest}"/>`
			).decision,
			'allow'
		);
		assert.equal(
			approvalAsk(
				transcript,
				`승인할까요?\n<harness-plan-file path="${planFile}" sha256="${digest}"/>`
			).decision,
			'deny'
		);
	});
});

test('Antigravity 구현자 테스트 훅이 swarm SYSTEM_MESSAGE 역할 기준으로 새 테스트 작성과 케이스 증가를 막고 QA·메인은 허용함', () => {
	const dir = mkdtempSync(join(tmpdir(), 'agy-impl-tests-'));

	try {
		mkdirSync(join(dir, 'tests/e2e'), { recursive: true });
		writeFileSync(join(dir, 'tests/e2e/a.spec.ts'), "test('a', () => {});\n");

		const workerTranscript = role => {
			const transcript = join(dir, `${role}.jsonl`);

			writeFileSync(
				transcript,
				`${JSON.stringify({
					type: 'SYSTEM_MESSAGE',
					content: `[Message] content=You have just started. Your assignment (recorded on the board as #1 for @${role}):\n.agents/agents/${role}.md`
				})}\n`
			);

			return transcript;
		};

		const writeNewTest = (transcriptPath, filePath = 'tests/perf/new.spec.ts') =>
			runAdapter('pre-tool-edit', 'block-implementer-new-tests', {
				toolCall: {
					id: 'w1',
					name: 'write_file',
					args: { Path: join(dir, filePath), Content: "test('x', () => {});\n" }
				},
				transcriptPath,
				cwd: dir
			});

		for (const role of ['frontend-developer', 'backend-developer', 'bug-fixer']) {
			const transcript = workerTranscript(role);

			assert.equal(writeNewTest(transcript).decision, 'deny');
			assert.equal(writeNewTest(transcript, 'src/app/page.tsx').decision, 'allow');
		}

		assert.equal(
			runAdapter('pre-tool-edit', 'block-implementer-new-tests', {
				toolCall: {
					id: 'e1',
					name: 'edit_file',
					args: {
						Path: join(dir, 'tests/e2e/a.spec.ts'),
						Target: "test('a', () => {});",
						Replacement: "test('a', () => {});\ntest('b', () => {});"
					}
				},
				transcriptPath: workerTranscript('frontend-developer'),
				cwd: dir
			}).decision,
			'deny'
		);

		assert.equal(
			runAdapter('pre-tool-edit', 'block-implementer-new-tests', {
				toolCall: {
					id: 'e2',
					name: 'edit_file',
					args: {
						Path: join(dir, 'tests/e2e/a.spec.ts'),
						Target: "test('a', () => {});",
						Replacement: ''
					}
				},
				transcriptPath: workerTranscript('frontend-developer'),
				cwd: dir
			}).decision,
			'allow'
		);

		assert.equal(writeNewTest(workerTranscript('qa-engineer')).decision, 'allow');

		const mainTranscript = join(dir, 'main.jsonl');

		writeFileSync(mainTranscript, `${JSON.stringify(agyUser('테스트 작성해'))}\n`);
		assert.equal(writeNewTest(mainTranscript).decision, 'allow');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('Antigravity 보고 요청 확인 훅이 보고 전용 턴의 소스 편집에는 ask를 반환하고 산출물·실행 지시는 allow함', () => {
	const editTarget = relPath => transcriptPath =>
		runAdapter('pre-tool-edit', 'confirm-edit-on-report-request', {
			toolCall: {
				id: 'r1',
				name: 'edit_file',
				args: { Path: join(H, relPath), Target: 'a', Replacement: 'b' }
			},
			transcriptPath,
			cwd: H
		});

	withAgyTranscript([agyUser('영향이 어떤지 검토 후 보고해')], transcript => {
		assert.equal(editTarget('src/app/page.tsx')(transcript).decision, 'ask');
		assert.equal(editTarget('artifacts/task-team/report.md')(transcript).decision, 'allow');
	});

	withAgyTranscript([agyUser('검토 후 수정해')], transcript => {
		assert.equal(editTarget('src/app/page.tsx')(transcript).decision, 'allow');
	});

	withAgyTranscript(
		[
			agyUser('영향이 어떤지 검토 후 보고해'),
			{
				type: 'PLANNER_RESPONSE',
				tool_calls: [
					{
						name: 'ask_question',
						args: { questions: [{ question: '진행?', options: ['수정해', '보고만'] }] }
					}
				]
			},
			{ type: 'GENERIC', content: 'A1: 수정해' }
		],
		transcript => {
			assert.equal(editTarget('src/app/page.tsx')(transcript).decision, 'allow');
		}
	);
});

test('Antigravity PreToolUse invoke_subagent에서 팀 역할 호출은 차단하고 research·내장 에이전트는 허용함', () => {
	const denied = runAdapter('pre-tool-subagent', 'enforce-swarm-for-team-roles', {
		toolCall: {
			id: 'sub-1',
			name: 'invoke_subagent',
			args: { TypeName: firstRole, Prompt: '작업 수행' }
		},
		cwd: H
	});

	assert.equal(denied.decision, 'deny');
	assert.match(denied.reason, new RegExp(`\\.agents/agents/${firstRole}\\.md`));
	assert.match(denied.reason, new RegExp(firstRoleModel));

	const allowed = runAdapter('pre-tool-subagent', 'enforce-swarm-for-team-roles', {
		toolCall: {
			id: 'sub-2',
			name: 'invoke_subagent',
			args: { TypeName: 'research', Prompt: '조사 수행' }
		},
		cwd: H
	});

	assert.equal(allowed.decision, 'allow');
});

test('Antigravity Stop 결정 질문 훅이 ask_question 없는 결정·승인 질문을 차단하고 응답 후·인용·값 입력은 허용함', () => {
	const stopDecision = (lastAssistantMessage, transcriptPath) =>
		runAdapter('stop', 'require-ask-tool-for-decisions', {
			continuationActive: false,
			lastAssistantMessage,
			transcriptPath,
			cwd: H
		});

	withAgyTranscript([agyUser('진행해')], transcript => {
		assert.equal(
			stopDecision('어느 방식으로 진행할까요?', transcript).decision,
			'continue'
		);
		assert.equal(stopDecision('진행을 승인해 주세요.', transcript).decision, 'continue');
		assert.equal(
			stopDecision('진행을 승인해 주세요. 다음 메시지 후 질문 창으로 묻겠습니다.', transcript).decision,
			'allow'
		);
		assert.equal(
			stopDecision('사용할 브랜치명을 알려 주세요.', transcript).decision,
			'allow'
		);
		assert.equal(
			stopDecision('> 어느 방식으로 진행할까요?\n\n인용입니다.', transcript).decision,
			'allow'
		);
	});

	withAgyTranscript(
		[
			agyUser('진행해'),
			{
				type: 'PLANNER_RESPONSE',
				tool_calls: [{ name: 'ask_question', args: { questions: [] } }]
			},
			{ type: 'GENERIC', content: 'A1: 옵션 A' }
		],
		transcript => {
			assert.equal(stopDecision('어느 방식으로 진행할까요?', transcript).decision, 'allow');
		}
	);

	// 새 USER_INPUT(source 생략 포함)이 오면 이전 턴 ask_question 이력이 초기화되어야 함
	withAgyTranscript(
		[
			agyUser('진행해'),
			{
				type: 'PLANNER_RESPONSE',
				tool_calls: [{ name: 'ask_question', args: { questions: [] } }]
			},
			{ type: 'GENERIC', content: 'A1: 옵션 A' },
			agyUser('다음 작업도 확인해')
		],
		transcript => {
			assert.equal(
				stopDecision('다음 작업도 정해 주세요.', transcript).decision,
				'continue'
			);
		}
	);
});

test('Antigravity Stop 완료 주장 훅이 USER_INPUT 완료 요청과 미확인 표현을 차단하고 정상 보고는 허용함', () => {
	withAgyTranscript(
		[agyUser('임시 파일 남기지 말고 모두 정리해')],
		(transcript, dir) => {
			const agyMock = join(dir, 'agy');
			const captured = join(dir, 'captured.txt');

			writeFileSync(
				agyMock,
				`#!/usr/bin/env python3
import json, sys
prompt = sys.argv[sys.argv.index("-p") + 1]
open(${JSON.stringify(captured)}, "w").write(prompt)
print(json.dumps({"ok": False, "reason": "미확인 완료 주장입니다."}, ensure_ascii=False))
`
			);
			chmodSync(agyMock, 0o755);

			const env = { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir };

			assert.equal(
				runAdapter(
					'stop',
					'block-unverified-claims',
					{
						continuationActive: false,
						lastAssistantMessage: '모두 완료했습니다.',
						transcriptPath: transcript,
						cwd: H
					},
					env
				).decision,
				'continue'
			);
			assert.ok(readFileSync(captured, 'utf8').includes('임시 파일 남기지 말고 모두 정리해'));

			assert.equal(
				runAdapter(
					'stop',
					'block-unverified-claims',
					{
						continuationActive: false,
						lastAssistantMessage: '임시 파일을 정리했습니다.',
						transcriptPath: transcript,
						cwd: H
					},
					env
				).decision,
				'allow'
			);
		}
	);
});

test('Antigravity PreInvocation 3종(이유·상태표·best practice)이 턴당 1회만 injectSteps를 주입하고 미매칭은 비워둠', () => {
	const dir = mkdtempSync(join(tmpdir(), 'agy-preinv-'));

	try {
		const transcript = join(dir, 'transcript_full.jsonl');
		const env = { TMPDIR: dir };

		const invoke = (hookName, conversationId) =>
			runAdapter(
				'pre-invocation',
				hookName,
				{
					conversationId,
					invocationNum: 1,
					transcriptPath: transcript,
					cwd: H
				},
				env
			);

		// 1. require-why-explanation
		writeFileSync(transcript, `${JSON.stringify(agyUser('이 파일은 왜 분리함?'))}\n`);
		const whyFirst = invoke('require-why-explanation', 'c-why');

		assert.equal(whyFirst.terminationBehavior, '');
		assert.match(whyFirst.injectSteps[0].systemMessage.systemMessage, /판단 근거\/원인/);
		assert.deepEqual(invoke('require-why-explanation', 'c-why'), {});

		// 2. require-status-verification
		writeFileSync(transcript, `${JSON.stringify(agyUser('구현 상태를 표로 정리해 줘'))}\n`);
		const statusFirst = invoke('require-status-verification', 'c-status');

		assert.match(statusFirst.injectSteps[0].systemMessage.systemMessage, /Read\/Grep/);
		assert.deepEqual(invoke('require-status-verification', 'c-status'), {});

		// 3. require-single-best-practice
		writeFileSync(transcript, `${JSON.stringify(agyUser('이 경우 best practice가 뭐야?'))}\n`);
		const bpFirst = invoke('require-single-best-practice', 'c-bp');

		assert.match(bpFirst.injectSteps[0].systemMessage.systemMessage, /권장안 하나/);
		assert.deepEqual(invoke('require-single-best-practice', 'c-bp'), {});

		// 4. 미매칭 요청은 3종 모두 {} 반환, 새 USER_INPUT이 오면 다시 매칭 시 주입
		writeFileSync(transcript, `${JSON.stringify(agyUser('파일 저장해'))}\n`);
		for (const hookName of [
			'require-why-explanation',
			'require-status-verification',
			'require-single-best-practice'
		]) {
			assert.deepEqual(invoke(hookName, 'c-none'), {});
		}

		// transcript에 이미 동일 SYSTEM_MESSAGE가 기록된 경우에도(표시 파일이 없어도) 재주입하지 않음
		writeFileSync(
			transcript,
			`${[
				agyUser('현재 반영됐는지 확인해'),
				{
					type: 'SYSTEM_MESSAGE',
					content: statusFirst.injectSteps[0].systemMessage.systemMessage
				}
			]
				.map(row => JSON.stringify(row))
				.join('\n')}\n`
		);

		assert.deepEqual(invoke('require-status-verification', 'c-status-fresh'), {});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('Antigravity PreToolUse update_steps에서 영어 전용 항목을 차단하고 한글 항목을 허용함', () => {
	const blocked = runAdapter('pre-tool-todo', 'require-korean-todo', {
		toolCall: {
			id: 'call-todo-1',
			name: 'update_steps',
			args: {
				steps: [
					{ title: 'Switch to develop and inspect delta', status: 'in_progress' },
					{ title: '테스트 검증', status: 'pending' }
				]
			}
		},
		cwd: H
	});

	assert.equal(blocked.decision, 'deny');
	assert.match(blocked.reason, /Switch to develop and inspect delta/);

	const allowed = runAdapter('pre-tool-todo', 'require-korean-todo', {
		toolCall: {
			id: 'call-todo-2',
			name: 'update_steps',
			args: {
				steps: [
					{ title: 'develop 브랜치 전환 및 변경 확인', status: 'in_progress' },
					{ title: 'PR 생성', status: 'pending' }
				]
			}
		},
		cwd: H
	});

	assert.equal(allowed.decision, 'allow');

	const hooksConfig = JSON.parse(readFileSync(join(H, '.agents/hooks.json'), 'utf8'));
	const preToolUse = JSON.stringify(hooksConfig['harness-guards'].PreToolUse);

	assert.ok(preToolUse.includes('update_steps'));
	assert.ok(preToolUse.includes('require-korean-todo'));
});

test('Antigravity swarm 구현 작업자 승인 검사가 질문 창 없는 병렬 추가를 차단한다', () => {
	const front = count => ({
		action: 'add',
		name: 'frontend-developer',
		brief: `작업자 수: ${count}\n구현`
	});

	const decide = (args, rows) =>
		withAgyTranscript(
			rows,
			transcript =>
				runAdapter('pre-tool-swarm', 'require-approval-for-parallel-implementers', {
					toolCall: { id: 'sw-now', name: 'swarm', args },
					transcriptPath: transcript,
					cwd: H
				}).decision
		);

	const asked = [
		agyUser('구현해'),
		{
			type: 'PLANNER_RESPONSE',
			tool_calls: [
				{ name: 'ask_question', args: { questions: [{ question: '구현 작업자 2명 병렬로 나눌까요?' }] } }
			]
		},
		{ type: 'GENERIC', content: 'Created At: x\nCompleted At: x\nA1: 예' }
	];

	const added = args => ({
		type: 'PLANNER_RESPONSE',
		tool_calls: [{ id: 'sw-before', name: 'swarm', args }]
	});

	assert.equal(decide(front(2), [...asked, added({ ...front(2), name: 'backend-developer' })]), 'allow');
	assert.equal(decide(front(1), [agyUser('구현해'), added({ ...front(1), name: 'bug-fixer' })]), 'deny');
	assert.equal(decide(front(3), [agyUser('ㄱㄱ')]), 'deny');
	assert.equal(decide({ action: 'add', name: 'code-reviewer', brief: '리뷰' }, [agyUser('리뷰해')]), 'allow');

	const denied = { type: 'GENERIC', status: 'ERROR', error: 'tool call denied by pre-tool hook: 차단' };

	const done = { type: 'GENERIC', status: 'DONE', content: 'x' };

	const fixer = added({ ...front(1), name: 'bug-fixer' });

	assert.equal(decide(front(1), [agyUser('구현해'), fixer, denied]), 'allow');
	assert.equal(decide(front(1), [agyUser('구현해'), fixer, done]), 'deny');
	assert.equal(decide(front(1), [agyUser('구현해'), fixer, { ...denied, error: 'timeout' }]), 'deny');
});




test('Antigravity 편집 어댑터가 보고 전용 상태의 확인 요청과 경로 예외를 전달함', () => {
	withAgyTranscript([agyUser('영향이 어떤지 검토 후 보고해')], (transcriptPath, dir) => {
		const conversationId = 'agy-report-fixture';
		const env = { ...process.env, TMPDIR: dir };

		const submit = prompt => {
			const result = spawnSync('sh', [join(H, '.claude/hooks/confirm-edit-on-report-request.sh')], {
				input: JSON.stringify({
					hook_event_name: 'UserPromptSubmit',
					session_id: conversationId,
					prompt
				}),
				encoding: 'utf8',
				env
			});

			assert.equal(result.status, 0, result.stderr);
			writeFileSync(transcriptPath, `${JSON.stringify(agyUser(prompt))}\n`);
		};

		const editTarget = filePath =>
			runAdapter(
				'pre-tool-edit',
				'confirm-edit-on-report-request',
				{
					conversationId,
					toolCall: {
						id: 'r1',
						name: 'edit_file',
						args: { Path: filePath, Target: 'a', Replacement: 'b' }
					},
					transcriptPath,
					cwd: H
				},
				{ TMPDIR: dir }
			);

		// 프로젝트의 기존 훅은 UserPromptSubmit이 남긴 상태를 사용
		submit('영향이 어떤지 검토 후 보고해');
		assert.equal(editTarget('/workspace/agy-fixture/src/app/page.tsx').decision, 'ask');
		assert.equal(editTarget('/workspace/agy-fixture/artifacts/report.md').decision, 'allow');
		assert.equal(editTarget(join(dir, 'report.md')).decision, 'allow');

		submit('검토 후 수정해');
		assert.equal(editTarget('/workspace/agy-fixture/src/app/page.tsx').decision, 'allow');
	});
});
