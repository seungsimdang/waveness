// Antigravity(Gemini) 훅 입력(camelCase)을 Claude·Codex 공용 훅 형식으로 변환해 실행하는 어댑터
// 사용법: node .agents/hooks/antigravity-hook-adapter.mjs <event> <hook-name> (stdin JSON)
// event: session-start | pre-invocation | pre-tool-bash | pre-tool-ask | pre-tool-todo | pre-tool-edit | pre-tool-subagent | pre-tool-swarm | post-tool-edit | stop
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = process.env.CLAUDE_PROJECT_DIR || resolve(ADAPTER_DIR, '../..');

function readJsonStdin() {
	try {
		return JSON.parse(readFileSync(0, 'utf8') || '{}');
	} catch {
		return {};
	}
}

function resolveHookScript(hookName) {
	const candidates = [
		join(HARNESS_ROOT, '.codex/hooks', `${hookName}.sh`),
		join(HARNESS_ROOT, '.claude/hooks', `${hookName}.sh`)
	];

	return candidates.find(candidate => existsSync(candidate)) ?? null;
}

function parseJsonSafe(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function resolveTranscriptPath(transcriptPath) {
	if (!transcriptPath) return '';

	if (basename(transcriptPath) === 'transcript.jsonl') {
		const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');

		if (existsSync(fullPath)) return fullPath;
	}

	return transcriptPath;
}

function extractUserRequestBody(content) {
	const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);

	return match ? match[1] : content;
}

function isAskQuestionCall(call) {
	const name = typeof call?.name === 'string' ? call.name : '';

	return name === 'ask_question' || name.endsWith(':ask_question') || name.endsWith('.ask_question');
}

function resolveSessionId(input, resolvedTranscript) {
	if (typeof input.conversationId === 'string' && input.conversationId.trim()) {
		return input.conversationId.trim();
	}

	if (resolvedTranscript) {
		return `agy-${createHash('sha256').update(resolvedTranscript).digest('hex').slice(0, 16)}`;
	}

	return 'default';
}

// Antigravity transcript에서 최신 사용자 경계·프롬프트·이미 주입된 SYSTEM_MESSAGE를 함께 추출
function extractTurnContext(input, resolvedTranscript) {
	let boundaryIndex = -1;
	let prompt = '';
	const injectedMessages = [];

	if (resolvedTranscript && existsSync(resolvedTranscript)) {
		try {
			const lines = readFileSync(resolvedTranscript, 'utf8').trim().split('\n');
			let pendingAsk = false;

			for (let i = 0; i < lines.length; i += 1) {
				const entry = parseJsonSafe(lines[i]);

				if (!entry) continue;

				if (entry.type === 'USER_INPUT' && typeof entry.content === 'string') {
					const body = extractUserRequestBody(entry.content);

					boundaryIndex = i;
					prompt = body;
					pendingAsk = false;
					injectedMessages.length = 0;
					continue;
				}

				if (entry.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
					if (entry.tool_calls.some(isAskQuestionCall)) pendingAsk = true;
					continue;
				}

				if (pendingAsk && entry.type === 'GENERIC') {
					const content = typeof entry.content === 'string' ? entry.content : '';
					const answers = [...content.matchAll(/^A\d+:\s*(.*)$/gm)].map(m => m[1]);

					if (answers.length > 0) {
						boundaryIndex = i;
						prompt = answers.join('\n');
						injectedMessages.length = 0;
					}

					pendingAsk = false;
					continue;
				}

				if (boundaryIndex >= 0 && entry.type === 'SYSTEM_MESSAGE' && typeof entry.content === 'string') {
					injectedMessages.push(entry.content);
				}
			}
		} catch {
			// transcript 해석 실패 시 lastUserInput으로 폴백
		}
	}

	if (!prompt.trim() && typeof input.lastUserInput === 'string' && input.lastUserInput.trim()) {
		prompt = extractUserRequestBody(input.lastUserInput);
	}

	const sessionId = resolveSessionId(input, resolvedTranscript);
	const safeSession = sessionId.replace(/[^\w.-]/g, '_');
	const turnId = `${safeSession}-turn-${boundaryIndex}`;

	return { boundaryIndex, injectedMessages, prompt, safeSession, sessionId, turnId };
}

function extractLastAssistantMessage(transcriptPath) {
	const resolvedPath = resolveTranscriptPath(transcriptPath);

	if (!resolvedPath || !existsSync(resolvedPath)) return '';

	try {
		const lines = readFileSync(resolvedPath, 'utf8').trim().split('\n');

		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const entry = parseJsonSafe(lines[i]);

			if (entry?.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string') {
				return entry.content;
			}
		}
	} catch {
		return '';
	}

	return '';
}

function readAgentRoles() {
	const agentsDir = join(HARNESS_ROOT, '.agents/agents');

	if (!existsSync(agentsDir)) return { agentsDir, roles: [] };

	const roles = readdirSync(agentsDir)
		.filter(file => file.endsWith('.md'))
		.map(file => file.slice(0, -3))
		.sort((a, b) => b.length - a.length);

	return { agentsDir, roles };
}

function matchRoleName(workerName, roles) {
	return roles.find(
		role =>
			workerName === role ||
			(workerName.startsWith(`${role}-`) && /^\d+$/.test(workerName.slice(role.length + 1))) ||
			workerName.endsWith(`-${role}`)
	);
}

function readSwarmRoleModel(agentsDir, role) {
	const specContent = readFileSync(join(agentsDir, `${role}.md`), 'utf8');
	const frontmatter = specContent.split(/^---$/m)[1] ?? '';

	return frontmatter.match(/^swarm_model:\s*(\S+)\s*$/m)?.[1];
}

// Antigravity swarm 워커는 초기 SYSTEM_MESSAGE의 @<worker> 배정 헤더로 역할을 식별
function inferAgentType(input, resolvedTranscript) {
	const explicit = input.agentType ?? input.agent_type;

	if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();

	if (!resolvedTranscript || !existsSync(resolvedTranscript)) return '';

	try {
		const { roles } = readAgentRoles();
		const lines = readFileSync(resolvedTranscript, 'utf8').trim().split('\n');

		for (const line of lines) {
			const entry = parseJsonSafe(line);

			if (entry?.type !== 'SYSTEM_MESSAGE' || typeof entry.content !== 'string') continue;

			const match = entry.content.match(
				/You have just started\. Your assignment \(recorded on the board as #\d+ for @([a-z0-9_-]+)\):/
			);

			if (!match) continue;

			const workerName = match[1];

			return matchRoleName(workerName, roles) ?? workerName;
		}
	} catch {
		return '';
	}

	return '';
}

function toPreToolDecision(result) {
	const stdout = (result.stdout ?? '').trim();
	const stderr = (result.stderr ?? '').trim();
	const parsed = parseJsonSafe(stdout);

	if (parsed?.hookSpecificOutput?.permissionDecision) {
		const decision = parsed.hookSpecificOutput.permissionDecision;

		if (decision === 'deny' || decision === 'ask') {
			return {
				decision,
				reason:
					parsed.hookSpecificOutput.permissionDecisionReason ||
					stderr ||
					'하네스 훅에 의해 차단 또는 확인이 필요합니다.'
			};
		}
	}

	if (parsed?.decision === 'block') {
		return {
			decision: 'deny',
			reason: parsed.reason || stderr || '하네스 훅에 의해 차단되었습니다.'
		};
	}

	if (result.status === 2) {
		return {
			decision: 'deny',
			reason: stderr || stdout || '하네스 훅에 의해 차단되었습니다.'
		};
	}

	return { decision: 'allow' };
}

function runShellHook(script, payload, cwd) {
	return spawnSync('sh', [script], {
		cwd: cwd || HARNESS_ROOT,
		input: JSON.stringify(payload),
		encoding: 'utf8',
		env: { ...process.env, CLAUDE_PROJECT_DIR: HARNESS_ROOT, HARNESS_RUNTIME: 'antigravity' }
	});
}

function handleSessionStart(input) {
	const syncScript = join(HARNESS_ROOT, '.harness/sync.sh');

	if (!existsSync(syncScript)) return {};

	const result = spawnSync('sh', [syncScript, 'session'], {
		cwd: input.cwd || HARNESS_ROOT,
		encoding: 'utf8'
	});

	const stdout = (result.stdout ?? '').trim();

	if (!stdout) return {};

	const parsed = parseJsonSafe(stdout);
	const message = parsed?.systemMessage ?? stdout;

	if (!message) return {};

	return {
		injectSteps: [
			{
				systemMessage: {
					systemMessage: message
				}
			}
		]
	};
}

// PreInvocation은 동일 턴에서도 재호출되므로, 턴 경계별로 1회만 systemMessage를 주입함
function handlePreInvocation(input, hookName) {
	const script = resolveHookScript(hookName);

	if (!script) return {};

	const resolvedTranscript = resolveTranscriptPath(input.transcriptPath);
	const { boundaryIndex, injectedMessages, prompt, safeSession, sessionId, turnId } =
		extractTurnContext(input, resolvedTranscript);

	if (!prompt.trim()) return {};

	const turnKey = `${boundaryIndex}:${createHash('sha256').update(prompt).digest('hex').slice(0, 12)}`;
	const markDir = join(process.env.TMPDIR || tmpdir(), 'agy-pre-invocation');
	const markFile = join(markDir, `${safeSession}-${hookName}`);

	try {
		if (existsSync(markFile) && readFileSync(markFile, 'utf8') === turnKey) {
			return {};
		}
	} catch {
		// 표시 파일 읽기 실패 시 계속 진행
	}

	const payload = {
		hook_event_name: 'UserPromptSubmit',
		prompt,
		cwd: input.cwd || HARNESS_ROOT,
		transcript_path: resolvedTranscript,
		session_id: sessionId,
		turn_id: turnId
	};

	const result = runShellHook(script, payload, input.cwd);
	const message = (result.stdout ?? '').trim();

	try {
		mkdirSync(markDir, { recursive: true });
		writeFileSync(markFile, turnKey);
	} catch {
		// 표시 파일 쓰기 실패 시 이번 주입만 수행
	}

	if (!message) return {};

	if (injectedMessages.some(existing => existing.includes(message))) {
		return {};
	}

	return {
		injectSteps: [
			{
				systemMessage: {
					systemMessage: message
				}
			}
		],
		terminationBehavior: ''
	};
}

function handlePreToolBash(input, hookName) {
	const script = resolveHookScript(hookName);

	if (!script) return { decision: 'allow' };

	const args = input.toolCall?.args ?? {};
	const command = args.CommandLine ?? args.command ?? '';

	const payload = {
		hook_event_name: 'PreToolUse',
		tool_name: 'Bash',
		tool_input: { command },
		cwd: input.cwd || HARNESS_ROOT,
		transcript_path: resolveTranscriptPath(input.transcriptPath),
		session_id: input.conversationId ?? ''
	};

	return toPreToolDecision(runShellHook(script, payload, input.cwd));
}

function toEditPayload(input, eventName) {
	const name = input.toolCall?.name?.split('.').at(-1);
	const args = input.toolCall?.args ?? {};
	const filePath = args.Path ?? args.file_path ?? '';
	const resolvedTranscript = resolveTranscriptPath(input.transcriptPath);
	const agentType = inferAgentType(input, resolvedTranscript);

	const toolInput =
		name === 'write_file'
			? {
					file_path: filePath,
					content: args.Content ?? args.content ?? ''
				}
			: {
					file_path: filePath,
					old_string: args.Target ?? args.old_string ?? '',
					new_string: args.Replacement ?? args.new_string ?? ''
				};

	const payload = {
		hook_event_name: eventName,
		tool_name: name === 'write_file' ? 'Write' : 'Edit',
		tool_input: toolInput,
		cwd: input.cwd || HARNESS_ROOT,
		transcript_path: resolvedTranscript,
		session_id: input.conversationId ?? ''
	};

	if (agentType) payload.agent_type = agentType;

	return payload;
}

// ask_question을 AskUserQuestion 형식으로 넘겨 질문 창 관련 훅을 공용 본문으로 판정
function handlePreToolAsk(input, hookName) {
	const script = resolveHookScript(hookName);

	if (!script) return { decision: 'allow' };

	const args = input.toolCall?.args ?? {};

	const payload = {
		hook_event_name: 'PreToolUse',
		tool_name: 'AskUserQuestion',
		tool_input: { questions: args.questions ?? [] },
		cwd: input.cwd || HARNESS_ROOT,
		transcript_path: resolveTranscriptPath(input.transcriptPath),
		session_id: input.conversationId ?? ''
	};

	return toPreToolDecision(runShellHook(script, payload, input.cwd));
}

// update_steps 호출 인자를 공용 체크리스트 훅으로 전달
function handlePreToolTodo(input, hookName) {
	const script = resolveHookScript(hookName);

	if (!script) return { decision: 'allow' };

	const args = input.toolCall?.args ?? {};

	const payload = {
		hook_event_name: 'PreToolUse',
		tool_name: 'update_steps',
		tool_input: args,
		cwd: input.cwd || HARNESS_ROOT,
		transcript_path: resolveTranscriptPath(input.transcriptPath),
		session_id: input.conversationId ?? ''
	};

	return toPreToolDecision(runShellHook(script, payload, input.cwd));
}

function handlePreToolEdit(input, hookName) {
	const script = resolveHookScript(hookName);

	if (!script) return { decision: 'allow' };

	const payload = toEditPayload(input, 'PreToolUse');

	return toPreToolDecision(runShellHook(script, payload, input.cwd));
}

function handlePostToolEdit(input, hookName) {
	if (input.error) return {};

	if (hookName === 'auto-format') {
		const formatter = join(HARNESS_ROOT, '.harness/auto-format.mjs');

		if (!existsSync(formatter)) return {};

		spawnSync('node', [formatter], {
			cwd: input.cwd || HARNESS_ROOT,
			input: JSON.stringify(input),
			encoding: 'utf8',
			env: { ...process.env, CLAUDE_PROJECT_DIR: HARNESS_ROOT, HARNESS_RUNTIME: 'antigravity' }
		});

		return {};
	}

	const script = resolveHookScript(hookName);

	if (!script) return {};

	runShellHook(script, toEditPayload(input, 'PostToolUse'), input.cwd);

	return {};
}

function handleStop(input, hookName) {
	if (input.continuationActive) return { decision: 'allow' };

	const script = resolveHookScript(hookName);

	if (!script) return { decision: 'allow' };

	const resolvedTranscript = resolveTranscriptPath(input.transcriptPath);
	const { sessionId, turnId } = extractTurnContext(input, resolvedTranscript);

	const payload = {
		hook_event_name: 'Stop',
		last_assistant_message:
			input.lastAssistantMessage ?? extractLastAssistantMessage(resolvedTranscript),
		transcript_path: resolvedTranscript,
		cwd: input.cwd || HARNESS_ROOT,
		session_id: sessionId,
		turn_id: turnId,
		stop_hook_active: Boolean(input.continuationActive)
	};

	const result = runShellHook(script, payload, input.cwd);
	const stdout = (result.stdout ?? '').trim();
	const stderr = (result.stderr ?? '').trim();
	const parsed = parseJsonSafe(stdout);

	if (parsed?.decision === 'block') {
		return {
			decision: 'continue',
			reason: parsed.reason || stderr || 'Stop 훅 조건을 충족한 뒤 다시 응답하세요.'
		};
	}

	if (result.status === 2) {
		return {
			decision: 'continue',
			reason: stderr || stdout || 'Stop 훅 조건을 충족한 뒤 다시 응답하세요.'
		};
	}

	return { decision: 'allow' };
}

// .agents/agents/*.md에 정의된 팀 역할은 invoke_subagent 대신 swarm(action: "add")로 호출하도록 강제
function handlePreToolSubagent(input, hookName) {
	const args = input.toolCall?.args ?? {};

	if (hookName && hookName !== 'enforce-swarm-for-team-roles') {
		const script = resolveHookScript(hookName);

		if (!script) return { decision: 'allow' };

		const payload = {
			hook_event_name: 'PreToolUse',
			tool_name: 'Agent',
			tool_input: args,
			cwd: input.cwd || HARNESS_ROOT,
			transcript_path: resolveTranscriptPath(input.transcriptPath),
			session_id: input.conversationId ?? ''
		};

		return toPreToolDecision(runShellHook(script, payload, input.cwd));
	}

	const requestedType = String(args.TypeName ?? args.type_name ?? args.subagent_type ?? '');
	const { agentsDir, roles } = readAgentRoles();

	if (!requestedType || !roles.includes(requestedType)) {
		return { decision: 'allow' };
	}

	const expectedRef = `.agents/agents/${requestedType}.md`;
	const expectedModel = readSwarmRoleModel(agentsDir, requestedType);
	const modelHint = expectedModel ? `, model: "${expectedModel}"` : '';

	return {
		decision: 'deny',
		reason: `팀 역할(${requestedType})은 invoke_subagent 대신 swarm(action: "add", name: "${requestedType}"${modelHint})로 호출하고 brief에 ${expectedRef} 필수 읽기 지시를 포함해야 합니다.`
	};
}

function handlePreToolSwarm(input, hookName) {
	const args = input.toolCall?.args ?? {};

	if (hookName && hookName !== 'verify-swarm-role') {
		const script = resolveHookScript(hookName);

		if (!script) return { decision: 'allow' };

		const payload = {
			hook_event_name: 'PreToolUse',
			tool_name: 'swarm',
			tool_input: args,
			cwd: input.cwd || HARNESS_ROOT,
			transcript_path: resolveTranscriptPath(input.transcriptPath),
			session_id: input.conversationId ?? ''
		};

		return toPreToolDecision(runShellHook(script, payload, input.cwd));
	}

	if (args.action !== 'add') return { decision: 'allow' };

	const { agentsDir, roles } = readAgentRoles();

	if (roles.length === 0) return { decision: 'allow' };

	const workerName = String(args.name ?? '');
	const matchedRole = matchRoleName(workerName, roles);

	if (!matchedRole) return { decision: 'allow' };

	const expectedRef = `.agents/agents/${matchedRole}.md`;
	const expectedModel = readSwarmRoleModel(agentsDir, matchedRole);
	const brief = String(args.brief ?? '');

	if (!brief.includes(expectedRef)) {
		return {
			decision: 'deny',
			reason: `swarm(action: "add") 호출 시 brief에 ${expectedRef} 경로 참조와 작업 전 필수 읽기 지시를 포함해야 합니다.`
		};
	}

	if (expectedModel && args.model !== expectedModel) {
		return {
			decision: 'deny',
			reason: `역할 ${matchedRole}의 swarm 모델은 ${expectedRef}의 swarm_model(${expectedModel})과 일치해야 합니다 (현재: ${args.model || '미지정'}).`
		};
	}

	return { decision: 'allow' };
}

const [, , event, hookName] = process.argv;
const input = readJsonStdin();
let output = {};

switch (event) {
	case 'session-start':
		output = handleSessionStart(input);
		break;
	case 'pre-invocation':
		output = handlePreInvocation(input, hookName);
		break;
	case 'pre-tool-bash':
		output = handlePreToolBash(input, hookName);
		break;
	case 'pre-tool-ask':
		output = handlePreToolAsk(input, hookName);
		break;
	case 'pre-tool-todo':
		output = handlePreToolTodo(input, hookName);
		break;
	case 'pre-tool-edit':
		output = handlePreToolEdit(input, hookName);
		break;
	case 'pre-tool-subagent':
		output = handlePreToolSubagent(input, hookName);
		break;
	case 'pre-tool-swarm':
		output = handlePreToolSwarm(input, hookName);
		break;
	case 'post-tool-edit':
		output = handlePostToolEdit(input, hookName);
		break;
	case 'stop':
		output = handleStop(input, hookName);
		break;
	default:
		output = {};
}

process.stdout.write(`${JSON.stringify(output)}\n`);
