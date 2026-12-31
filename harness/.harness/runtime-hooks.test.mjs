// 포트폴리오 lint 테스트의 공용 훅 회귀 검사. 판정 CLI는 고정 응답으로 대체함

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const H = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// pre-commit 안에서는 GIT_DIR 등이 설정돼 임시 저장소 대신 실제 저장소를 가리키므로 제거
const env = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
);

const marks = mkdtempSync(join(tmpdir(), 'harness-runtime-'));

process.on('exit', () => rmSync(marks, { recursive: true, force: true }));

const run = (tool, hook, input, cwd = H) =>
	spawnSync('sh', [resolve(H, tool, 'hooks', `${hook}.sh`)], {
		cwd,
		input: JSON.stringify(input),
		encoding: 'utf8',
		env: { ...env, TMPDIR: marks, CLAUDE_PROJECT_DIR: cwd }
	});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 커밋 훅이 정상 메시지를 허용하고 금지 트레일러와 종결어미를 차단한다`, () => {
		assert.equal(
			run(tool, 'block-attribution-trailers', {
				tool_input: { command: 'git commit -m "fix: 탐색 수정"' }
			}).status,
			0
		);
		for (const trailer of ['Co-Authored-By', 'Claude-Session']) {
			assert.equal(
				run(tool, 'block-attribution-trailers', {
					tool_input: {
						command: `git commit -m "fix: 탐색 수정\n\n${trailer}: sample"`
					}
				}).status,
				2
			);
		}

		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: { command: 'git commit -m "fix: 탐색 수정"' }
			}).status,
			0
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: { command: 'git commit -m "fix: 탐색을 수정했다"' }
			}).status,
			2
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command: 'git commit -m "fix: 탐색 수정" -m "- 캐시 정리\n- 경로 수정"'
				}
			}).status,
			0
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command: 'git commit -m "fix: 탐색 수정" -m "- 캐시 정리" -m "- 경로 수정"'
				}
			}).status,
			2
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command:
						'git commit -m "fix: 탐색 수정" -m "Harness-Sync: Claude만 수정\nHarness-Scope: sync"'
				}
			}).status,
			0
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command: 'git commit -m "fix: 탐색 수정" -m "Harness-Scope: sync\n이어지는 문장"'
				}
			}).status,
			2
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command: 'git commit -m "fix: 탐색 수정" -m "- 캐시를 정리했다"'
				}
			}).status,
			2
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command: 'git commit -m "fix: 탐색 수정" -m "- 캐시 정리\n- 경로를 수정했다"'
				}
			}).status,
			2
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command:
						'cat >> notes.md <<\'EOF\'\n- 작업을 완료했다\nEOF\ngit commit -m "docs: 메모 추가"'
				}
			}).status,
			0
		);
		assert.equal(
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command: 'cat > example.md <<\'EOF\'\ngit commit -m "a" -m "- b" -m "- c"\nEOF'
				}
			}).status,
			0
		);

		// 한 명령의 커밋 여러 개는 메시지마다 따로 검사함
		const commits = (...messages) =>
			run(tool, 'enforce-commit-msg-style', {
				tool_input: {
					command: messages
						.map((message) => `git commit -m "$(cat <<'EOF'\n${message}\nEOF\n)"`)
						.join('\n')
				}
			}).status;

		assert.equal(commits('fix: 탐색 수정\n\n- 캐시 정리', 'docs: 메모 추가'), 0);
		assert.equal(commits('fix: 탐색 수정\n\n- 캐시 정리', 'docs: 메모를 추가했다'), 2);
		assert.equal(commits('fix: 탐색 수정', 'docs: 메모 추가\n\n- 캐시 정리\n이어지는 줄'), 2);
	});
	test(`${tool} lint 경고 훅이 경고가 있는 변경 파일의 커밋만 차단한다`, () => {
		const repo = mkdtempSync(join(marks, 'lint-'));
		const git = (...args) => spawnSync('git', args, { cwd: repo, env });

		git('init', '-q');
		git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
		writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
		writeFileSync(join(repo, 'biome.json'), '{}');
		mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });

		// 경고 옵션이 붙고 파일에 WARN이 있으면 실패하는 가짜 biome
		const biome = join(repo, 'node_modules/.bin/biome');

		writeFileSync(
			biome,
			'#!/bin/sh\necho "$@" | grep -q -- --error-on-warnings || exit 3\nfor f; do [ -f "$f" ] && grep -q WARN "$f" && exit 1; done\nexit 0\n'
		);
		chmodSync(biome, 0o755);

		const lint = (command, cwd = repo) =>
			run(tool, 'block-lint-warnings-on-commit', { cwd, tool_input: { command } }, cwd).status;

		writeFileSync(join(repo, 'a.ts'), 'ok\n');
		assert.equal(lint('git commit -m "a"'), 0);
		writeFileSync(join(repo, 'b.ts'), 'WARN\n');
		assert.equal(lint('git add . && git commit -m "a"'), 2);
		assert.equal(lint('git commit -am "a"'), 2);
		assert.equal(lint('git commit -m "a"'), 0);
		assert.equal(lint('git status'), 0);
		assert.equal(lint('echo "git commit"'), 0);
		git('add', 'b.ts');
		assert.equal(lint('git commit -m "a"'), 2);
		assert.equal(lint(`cd ${repo} && git commit -m "a"`, marks), 2);
		assert.equal(lint(`git -C ${repo} commit -m "a"`, marks), 2);
		assert.equal(lint('git commit --amend -m "a"'), 2);
		writeFileSync(join(repo, 'b.ts'), 'ok\n');
		mkdirSync(join(repo, '.harness'));
		writeFileSync(
			join(repo, '.harness/biome-check.mjs'),
			'if (!process.argv.includes("--error-on-warnings")) throw new Error("경고 옵션 누락"); console.error("문장 사이 빈 줄"); process.exit(1);\n'
		);

		const spacing = run(
			tool,
			'block-lint-warnings-on-commit',
			{
				cwd: repo,
				tool_input: { command: 'git commit -m "a"' }
			},
			repo
		);

		assert.equal(spacing.status, 2);
		assert.match(spacing.stderr, /문장 사이 빈 줄/);
		writeFileSync(
			join(repo, '.harness/biome-check.mjs'),
			'if (process.argv.some(arg => arg.startsWith("--files-ignore-unknown"))) throw new Error("중복 옵션 전달"); if (!process.argv.includes("--error-on-warnings")) throw new Error("경고 옵션 누락");\n'
		);
		assert.equal(lint('git commit -m "a"'), 0);
		rmSync(join(repo, 'biome.json'));
		assert.equal(lint('git commit -m "a"'), 0);
	});
	test(`${tool} 커밋 훅이 oxlint 경고 차단 옵션과 archlint 함께 실행을 검사한다`, () => {
		const repo = mkdtempSync(join(marks, 'oxlint-archlint-'));
		const git = (...args) => spawnSync('git', args, { cwd: repo, env });

		git('init', '-q');
		git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
		writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
		writeFileSync(join(repo, '.oxlintrc.json'), '{}');
		mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });

		const oxlint = join(repo, 'node_modules/.bin/oxlint');

		writeFileSync(
			oxlint,
			'#!/bin/sh\necho "$@" | grep -q -- --deny-warnings || exit 3\necho "$@" | grep -q -- --no-error-on-unmatched-pattern || exit 4\nfor f; do [ -f "$f" ] && grep -q WARN "$f" && exit 1; done\nexit 0\n'
		);
		chmodSync(oxlint, 0o755);

		const lint = (command, cwd = repo) =>
			run(tool, 'block-lint-warnings-on-commit', { cwd, tool_input: { command } }, cwd).status;

		writeFileSync(join(repo, 'ok.ts'), 'ok\n');
		git('add', 'ok.ts');
		assert.equal(lint('git commit -m "a"'), 0);
		writeFileSync(join(repo, 'bad.ts'), 'WARN\n');
		git('add', 'bad.ts');
		assert.equal(lint('git commit -m "a"'), 2);
		writeFileSync(join(repo, 'bad.ts'), 'ok\n');
		git('add', 'bad.ts');
		assert.equal(lint('git commit -m "a"'), 0);

		writeFileSync(join(repo, '.archlint.yaml'), 'rules: {}\n');

		const archlint = join(repo, 'node_modules/.bin/archlint');

		writeFileSync(
			archlint,
			'#!/bin/sh\n[ "$1" = "scan" ] && [ "$2" = "--quiet" ] || exit 3\n[ -f archlint.fail ] && exit 1\nexit 0\n'
		);
		chmodSync(archlint, 0o755);

		writeFileSync(join(repo, 'archlint.fail'), '1\n');
		assert.equal(lint('git commit -m "a"'), 2);

		git('reset', '-q', 'ok.ts', 'bad.ts');
		writeFileSync(join(repo, 'README.md'), 'docs\n');
		git('add', 'README.md');
		assert.equal(lint('git commit -m "a"'), 0);

		rmSync(join(repo, 'archlint.fail'));
		git('add', 'ok.ts');
		assert.equal(lint('git commit -m "a"'), 0);
	});
	test(`${tool} 소스 대시 훅이 앱 위반을 차단하고 정상 소스를 허용한다`, () => {
		assert.equal(
			run(tool, 'block-em-dash-in-source', {
				tool_name: 'Write',
				tool_input: {
					file_path: 'src/app/page.tsx',
					content: 'export const value = "정상";'
				}
			}).status,
			0
		);
		assert.equal(
			run(tool, 'block-em-dash-in-source', {
				tool_name: 'Write',
				tool_input: {
					file_path: 'src/app/page.tsx',
					content: 'export const value = "bad — text";'
				}
			}).status,
			2
		);
		assert.equal(
			run(tool, 'block-em-dash-in-source', {
				tool_name: 'Write',
				tool_input: {
					file_path: '__tests__/lint/sample.test.ts',
					content: 'const sample = "bad — text";'
				}
			}).status,
			0
		);
	});
	test(`${tool} 보고 전용 요청 턴의 소스 편집만 사용자 확인을 요청한다`, () => {
		const session = `report-gate-${tool.slice(1)}-${process.pid}`;

		const prompt = text =>
			run(tool, 'confirm-edit-on-report-request', {
				hook_event_name: 'UserPromptSubmit',
				session_id: session,
				prompt: text
			});

		const edit = file_path =>
			run(tool, 'confirm-edit-on-report-request', {
				hook_event_name: 'PreToolUse',
				session_id: session,
				tool_name: 'Edit',
				tool_input: { file_path }
			}).stdout.includes('"ask"');

		prompt('명세 업데이트 및 훅 강제 필요한지 판단하여 보고해');
		assert.equal(edit('/repo/.claude/hooks/sample.sh'), true);
		assert.equal(edit('/repo/artifacts/task-team/report.md'), false);
		assert.equal(edit('/Users/u/.claude/projects/p/memory/note.md'), false);

		const tempRepo = realpathSync(mkdtempSync(join(tmpdir(), 'report-gate-repo-')));

		try {
			assert.equal(spawnSync('git', ['init', '-q', tempRepo], { env }).status, 0);

			const tempEdit = file_path =>
				run(
					tool,
					'confirm-edit-on-report-request',
					{
						hook_event_name: 'PreToolUse',
						session_id: session,
						tool_name: 'Edit',
						tool_input: { file_path }
					},
					tempRepo
				).stdout.includes('"ask"');

			assert.equal(tempEdit(join(tempRepo, 'src/app/page.tsx')), true);
			assert.equal(tempEdit(join(tempRepo, 'artifacts/report.md')), false);
			assert.equal(tempEdit('/private/tmp/outside-report.txt'), false);

			const agy = file_path =>
				spawnSync('sh', [resolve(H, tool, 'hooks/confirm-edit-on-report-request.sh')], {
					cwd: tempRepo,
					env: { ...env, HARNESS_RUNTIME: 'antigravity' },
					encoding: 'utf8',
					input: JSON.stringify({
						hook_event_name: 'PreToolUse',
						last_user_input: '검토 후 보고해',
						tool_input: { file_path }
					})
				}).stdout.includes('"ask"');

			assert.equal(agy(join(tempRepo, 'src/app/page.tsx')), true);
			assert.equal(agy('/private/tmp/outside-report.txt'), false);
		} finally {
			rmSync(tempRepo, { recursive: true, force: true });
		}

		prompt('검토 후 보고하고 문제 있으면 고쳐');
		assert.equal(edit('/repo/src/app/page.tsx'), false);
		prompt('가능한 내용은 강제해');
		assert.equal(edit('/repo/src/app/page.tsx'), false);
		for (const execution of [
			'해시 청사진대로 적용 후 커밋·푸시',
			'청사진대로 적용 후 마무리',
			'청사진대로 수정 후 amend하여 커밋/푸시해',
			'청사진대로 수정하고 마무리',
			'청사진대로 amend하여 마무리',
			'청사진대로 커밋/푸시해',
			'청사진은 승인.',
			'오탐이야? 청사진은 승인.'
		]) {
			prompt(execution);
			assert.equal(edit('/repo/src/app/page.tsx'), false);
		}

		for (const report of [
			'청사진을 검토해서 보고해',
			'적용 후 영향이 어떤지 판단하여 보고해',
			'청사진 보여줘',
			'수정 후 영향이 어떤지 판단하여 보고해',
			'커밋/푸시해도 되는지 판단하여 보고해',
			'승인이 필요한지 판단하여 보고해'
		]) {
			prompt(report);
			assert.equal(edit('/repo/src/app/page.tsx'), true);
		}
	});
	test(`${tool} 주석 줄바꿈 훅이 문장 중간 줄바꿈을 차단하고 한 줄 한 문장을 허용한다`, () => {
		const write = content =>
			run(tool, 'block-comment-line-wrap', {
				tool_name: 'Write',
				tool_input: { file_path: 'src/app/page.tsx', content }
			}).status;

		assert.equal(write('// 첫 문장 요약함\n// 두 번째 문장 설명함\nconst a = 1;'), 0);
		assert.equal(write('/**\n * 첫 문장 요약함\n * 두 번째 문장 설명함\n */'), 0);
		assert.equal(write('// 캐시 키는\n// 세션과 경로로 구성함'), 2);
		assert.equal(write('// Keeps the cache\n// warm between requests.'), 2);
		assert.equal(write('// 수정함. 다음 단계 진행함'), 2);
		assert.equal(write('/*\n첫 줄 설명함\n*/'), 2);

		const shell = content =>
			run(tool, 'block-comment-line-wrap', {
				tool_name: 'Write',
				tool_input: { file_path: '.claude/hooks/sample.sh', content }
			}).status;

		assert.equal(shell('#!/bin/sh\n# 첫 문장 요약함\n# 두 번째 문장 설명함'), 0);
		assert.equal(shell('#!/bin/sh\n# 커밋 메시지를\n# 검사함'), 2);
		assert.equal(shell('#!/bin/sh\n# 커밋 메시지를 검사한다.'), 2);
		assert.equal(
			run(tool, 'block-comment-line-wrap', {
				tool_name: 'Write',
				tool_input: {
					file_path: '__tests__/lint/sample.test.ts',
					content: '// 캐시 키는\n// 세션과 경로로 구성함'
				}
			}).status,
			0
		);
	});
	test(`${tool} 런타임 안전 훅이 파괴적 명령을 차단한다`, () => {
		assert.equal(
			run(tool, 'git-safety-guard', {
				tool_input: { command: 'git reset --hard' }
			}).status,
			2
		);
		assert.equal(
			run(tool, 'git-safety-guard', {
				tool_input: { command: 'pkill -f "next-server"' }
			}).status,
			2
		);
		assert.equal(
			run(tool, 'git-safety-guard', {
				tool_input: { command: 'kill $(lsof -ti tcp:3100)' }
			}).status,
			0
		);
		for (const command of [
			"python3 - <<'EOF'\nnote = '프로세스 이름 기준 종료(pkill, killall) 금지'\nEOF",
			'git commit -m "docs: (pkill) 차단 문구 정리"',
			"echo 'x; killall node'"
		]) {
			assert.equal(run(tool, 'git-safety-guard', { tool_input: { command } }).status, 0);
		}

		assert.equal(
			run(tool, 'git-safety-guard', {
				tool_input: { command: "cat <<'EOF'\n본문\nEOF\nkillall node" }
			}).status,
			2
		);
	});
	test(`${tool} manualMerge 저장소의 PR 병합만 예외 없이 차단한다`, () => {
		const hub = mkdtempSync(join(tmpdir(), 'harness-manual-merge-'));
		const repo = join(hub, 'project');

		mkdirSync(join(hub, '.harness'));
		mkdirSync(repo);
		writeFileSync(
			join(hub, '.harness/projects.json'),
			JSON.stringify({
				projects: [
					{ repo: 'Org/manual-app', branch: 'main', manualMerge: true },
					{ repo: 'Org/auto-app', branch: 'main' }
				]
			})
		);
		spawnSync('git', ['init', '-q'], { cwd: repo, env });
		spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:Org/manual-app.git'], {
			cwd: repo,
			env
		});

		const merge = (command, cwd = H, hubPath = hub) =>
			spawnSync('sh', [resolve(H, tool, 'hooks', 'block-manual-merge-repo.sh')], {
				cwd,
				input: JSON.stringify({ tool_input: { command }, cwd }),
				encoding: 'utf8',
				env: { ...env, TMPDIR: marks, CLAUDE_PROJECT_DIR: cwd, HARNESS_HUB: hubPath }
			}).status;

		try {
			for (const command of [
				'gh pr merge 3 -R Org/manual-app --merge',
				'gh api --method PUT repos/Org/manual-app/pulls/3/merge',
				`for x in a:1; do gh pr merge \${x##*:} -R \${x%%:*} --merge; done`
			])
				assert.equal(merge(command), 2, command);

			assert.equal(merge('gh pr merge 3 --merge', repo), 2);

			for (const command of [
				'gh pr merge 3 -R Org/auto-app --merge',
				'gh pr view 3 -R Org/manual-app',
				'git commit -m "docs: gh pr merge -R Org/manual-app 차단 설명"'
			])
				assert.equal(merge(command), 0, command);

			assert.equal(merge('gh pr merge 3 -R Org/manual-app --merge', H, join(hub, 'none')), 0);
		} finally {
			rmSync(hub, { recursive: true, force: true });
		}
	});
	test(`${tool} 새 브랜치 생성은 브랜치 수와 무관하고 살아 있는 worktree에만 차단된다`, () => {
		const repo = mkdtempSync(join(tmpdir(), 'portfolio-branch-'));
		const git = (...args) => spawnSync('git', args, { cwd: repo, env });

		const create = () =>
			run(tool, 'git-safety-guard', { tool_input: { command: 'git switch -c feature/next' } }, repo)
				.status;

		try {
			git('init', '-q');
			git(
				'-c',
				'user.name=t',
				'-c',
				'user.email=t@t',
				'commit',
				'-q',
				'--allow-empty',
				'-m',
				'init'
			);
			for (const name of ['a', 'b', 'c', 'd', 'e']) git('branch', name);

			assert.equal(create(), 0);
			git('worktree', 'add', '-q', join(repo, 'wt'), 'a');
			assert.equal(create(), 2);
			rmSync(join(repo, 'wt'), { recursive: true, force: true });
			assert.equal(create(), 0);
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
	test(`${tool} best practice 안내 훅이 키워드에만 조건부 지시를 추가하고 차단하지 않는다`, () => {
		for (const prompt of [
			'pre-push에서 e2e 돌리는 게 Best Practice야?',
			'베스트 프랙티스가 뭐야'
		]) {
			const result = run(tool, 'require-single-best-practice', { prompt });

			assert.equal(result.status, 0);
			assert.ok(result.stdout.includes('권장안 하나'));
		}

		const other = run(tool, 'require-single-best-practice', {
			prompt: 'pre-push 설정 보여줘'
		});

		assert.equal(other.status, 0);
		assert.equal(other.stdout, '');
	});
	test(`${tool} 가능 여부 안내 훅이 키워드에만 조건부 지시를 추가하고 차단하지 않는다`, () => {
		for (const prompt of ['훅으로 강제할 수 있어?', '이거 가능해?']) {
			const result = run(tool, 'require-feasibility-verdict', { prompt });

			assert.equal(result.status, 0);
			assert.ok(result.stdout.includes('가능합니다'));
		}

		const other = run(tool, 'require-feasibility-verdict', {
			prompt: 'pre-push 설정 보여줘'
		});

		assert.equal(other.status, 0);
		assert.equal(other.stdout, '');
	});
	test(`${tool} 안내 훅이 subagent 보고와 붙여넣은 내용에는 반응하지 않는다`, () => {
		const quoted = [
			'<agent-message from="a1">\n  왜 best practice 표로 리스트업이 가능할까?\n</agent-message>',
			'<pasted_content id="p1">\n왜 best practice 표로 리스트업이 가능할까?\n</pasted_content id="p1">'
		];

		for (const hook of [
			'require-why-explanation',
			'require-status-verification',
			'require-single-best-practice',
			'require-feasibility-verdict',
			'confirm-edit-on-report-request'
		]) {
			for (const prompt of quoted) {
				const result = run(tool, hook, {
					hook_event_name: 'UserPromptSubmit',
					session_id: 'quoted',
					prompt
				});

				assert.equal(result.status, 0);
				assert.equal(result.stdout, '');
			}
		}

		assert.ok(
			run(tool, 'require-why-explanation', {
				prompt: `${quoted[1]}\n\n-> 왜 이렇게 돼?`
			}).stdout.includes('판단 근거')
		);
	});
	test(`${tool} 원인 설명 안내 훅이 실행을 차단하지 않는다`, () => {
		const result = run(tool, 'require-why-explanation', {
			prompt: '왜 변경했어?'
		});

		assert.equal(result.status, 0);
		assert.ok(result.stdout.includes('판단 근거'));
	});
}

test('클로드 에이전트 실행 훅이 fork 스폰과 worktree 진입, 격리 없는 구현자 스폰을 차단한다', () => {
	const claude = (hook, input, cwd) => run('.claude', hook, input, cwd);

	assert.equal(claude('block-fork-spawn', { tool_input: { subagent_type: 'fork' } }).status, 2);
	assert.equal(
		claude('block-fork-spawn', { tool_input: { subagent_type: 'qa-engineer' } }).status,
		0
	);
	assert.equal(claude('orchestrator-no-worktree', {}).status, 2);
	assert.equal(claude('orchestrator-no-worktree', { agent_id: 'implementation' }).status, 0);

	// 중단 지시가 없는 턴의 TaskStop은 사용자 확인을 받고, 지시가 있으면 통과
	const stopWith = (...prompts) =>
		withTmp('portfolio-task-stop-', tmp => {
			const transcript = join(tmp, 'transcript.jsonl');

			writeFileSync(
				transcript,
				`${[
					{ type: 'user', message: { content: prompts[0] } },
					...prompts
						.slice(1)
						.map(prompt => ({ type: 'attachment', attachment: { type: 'queued_command', prompt } }))
				]
					.map(entry => JSON.stringify(entry))
					.join('\n')}\n`
			);

			const out = claude('confirm-task-stop', {
				transcript_path: transcript,
				tool_input: { task_id: 'a1' }
			}).stdout.trim();

			return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'allow';
		});

	assert.equal(stopWith('간단한 수정은 agent 스폰하지 말고 직접 진행해'), 'ask');
	assert.equal(stopWith('이어서 작업해', 'T06 구현자 멈춰'), 'allow');
	assert.equal(stopWith('<task-notification>stop</task-notification>'), 'ask');
	assert.equal(stopWith('중단하지 말고 계속해'), 'ask');
	assert.equal(stopWith('멈춰', '계속해'), 'ask');
	assert.equal(stopWith('계속해', '멈춰'), 'allow');

	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-hooks-'));

	try {
		spawnSync('git', ['init', '-q'], { cwd: fixture, env });

		const isolation = (subagent_type, isolationValue) =>
			claude(
				'require-isolation-when-dirty',
				{ tool_input: { subagent_type, ...(isolationValue ? { isolation: isolationValue } : {}) } },
				fixture
			).status;

		const agents = join(fixture, '.claude', 'agents');

		mkdirSync(agents, { recursive: true });
		writeFileSync(
			join(agents, 'implementer.md'),
			'---\nname: implementer\ntools: Read, Edit, Bash\n---\n'
		);
		writeFileSync(join(agents, 'reader.md'), '---\nname: reader\ntools: Read, Grep\n---\n');
		writeFileSync(join(agents, 'inherits.md'), '---\nname: inherits\n---\n');
		spawnSync('git', ['add', '-A'], { cwd: fixture, env });
		assert.equal(
			spawnSync(
				'git',
				['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--no-gpg-sign', '-qm', 'init'],
				{ cwd: fixture, env }
			).status,
			0
		);

		// 쓰기 가능 역할(정의 tools, tools 없음, 이름 미상 내장)은 깨끗한 트리에서도 격리 없이 차단
		for (const type of ['implementer', 'inherits', 'general-purpose', undefined]) {
			assert.equal(isolation(type), 2);
			assert.equal(isolation(type, 'worktree'), 0);
		}

		// 다른 subagent가 남긴 worktree 폴더는 dirty로 보지 않음
		mkdirSync(join(fixture, '.claude', 'worktrees', 'agent-x'), { recursive: true });
		writeFileSync(join(fixture, '.claude', 'worktrees', 'agent-x', 'probe.txt'), 'x');
		assert.equal(isolation('implementer', 'worktree'), 0);

		// 미커밋 변경이 있으면 쓰기 가능 역할은 격리 스폰도 차단, 읽기 전용 역할은 격리 없이 통과
		writeFileSync(join(fixture, 'dirty.txt'), 'changed');
		assert.equal(isolation('implementer', 'worktree'), 2);
		for (const type of ['reader', 'Explore', 'web-fetch']) assert.equal(isolation(type), 0);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test('위임 지시문이 git 무시 대상 파일을 절대경로 없이 상대 경로로만 넘기면 차단한다', () => {
	const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'portfolio-ignored-path-')));

	try {
		spawnSync('git', ['init', '-q'], { cwd: fixture, env });
		mkdirSync(join(fixture, 'ref'), { recursive: true });
		writeFileSync(join(fixture, '.gitignore'), '*.pdf\n');
		writeFileSync(join(fixture, 'ref', 'manual.pdf'), 'pdf');
		writeFileSync(join(fixture, 'ref', 'note.md'), 'note');

		const spawn = (tool, tool_input) =>
			run(tool, 'require-abs-path-for-ignored', { tool_input }, fixture).status;

		const isolated = prompt => ({ prompt, isolation: 'worktree' });

		for (const tool of ['.claude', '.codex']) {
			assert.equal(spawn(tool, isolated('ref/manual.pdf를 읽어라')), 2);
			assert.equal(
				spawn(tool, isolated(`${join(fixture, 'ref', 'manual.pdf')}를 읽어라(ref/manual.pdf)`)),
				0
			);
			assert.equal(spawn(tool, isolated('ref/note.md를 읽어라')), 0);
			assert.equal(spawn(tool, isolated('ref/new.pdf를 만들어라')), 0);
		}

		// Claude는 격리 없는 스폰을 통과시키고, Codex·Antigravity 경로는 격리 필드 없이도 검사함
		assert.equal(spawn('.claude', { prompt: 'ref/manual.pdf를 읽어라' }), 0);
		assert.equal(spawn('.codex', { message: 'ref/manual.pdf를 읽어라' }), 2);
		assert.equal(spawn('.codex', { brief: '`ref/manual.pdf`를 읽어라' }), 2);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test('클로드 스폰 도구 선언 훅이 선언 누락과 정의에 없는 도구를 차단한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-agent-tools-'));

	try {
		mkdirSync(join(fixture, '.claude', 'agents'), { recursive: true });

		const definition = join(fixture, '.claude', 'agents', 'designer.md');

		const spawn = (subagent_type, prompt) =>
			run(
				'.claude',
				'require-agent-tool-declaration',
				{ tool_input: { subagent_type, prompt } },
				fixture
			);

		const webTask = '필요 도구: Read, WebSearch\n카드 디자인 근거를 조사하라';

		writeFileSync(definition, '---\nname: designer\ntools: Read, Write\n---\n');
		assert.equal(spawn('designer', '카드 디자인 근거를 조사하라').status, 2);

		const missing = spawn('designer', webTask);

		assert.equal(missing.status, 2);
		assert.ok(missing.stderr.includes('WebSearch'));
		assert.equal(spawn('designer', '필요 도구: 없음\n요약만 하라').status, 0);

		writeFileSync(definition, '---\nname: designer\ntools: Read, Write, WebSearch\n---\n');

		const allowed = spawn('designer', webTask);

		assert.equal(allowed.status, 0);
		assert.deepEqual(JSON.parse(allowed.stdout).hookSpecificOutput, {
			hookEventName: 'PreToolUse',
			permissionDecision: 'allow',
			updatedInput: {
				subagent_type: 'designer',
				prompt: '카드 디자인 근거를 조사하라'
			}
		});
		assert.equal(spawn('general-purpose', webTask).status, 0);
		assert.equal(spawn('general-purpose', '선언 없이 조사하라').status, 2);
		assert.equal(spawn('fork', '선언 없이 조사하라').status, 0);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test('클로드 스폰 모델 훅이 정의의 model·effort 덮어쓰기만 차단한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-agent-model-'));

	try {
		mkdirSync(join(fixture, '.claude', 'agents'), { recursive: true });
		writeFileSync(
			join(fixture, '.claude', 'agents', 'backend-developer.md'),
			'---\nname: backend-developer\ntools: Read, Edit\nmodel: sonnet\neffort: medium\n---\n'
		);

		const spawn = (subagent_type, extra) =>
			run(
				'.claude',
				'require-agent-tool-declaration',
				{ tool_input: { subagent_type, prompt: '필요 도구: Read\n고쳐라', ...extra } },
				fixture
			);

		const model = spawn('backend-developer', { model: 'haiku' });

		assert.equal(model.status, 2);
		assert.ok(model.stderr.includes('model'));
		assert.equal(spawn('backend-developer', { effort: 'low' }).status, 2);
		assert.equal(spawn('backend-developer', { model: 'sonnet', effort: 'medium' }).status, 0);
		assert.equal(spawn('backend-developer', {}).status, 0);
		assert.equal(spawn('general-purpose', { model: 'haiku' }).status, 0);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 가능 여부 훅이 Stop에서 첫 문장 판정이 없는 응답을 막는다`, () => {
		const marks = mkdtempSync(join(tmpdir(), 'portfolio-feasibility-'));

		// 실제 LLM 대신 판정 결과를 고정한 스크립트를 판정기로 씀
		const judge = ask => {
			const path = join(marks, `judge-${ask}.sh`);

			writeFileSync(path, `#!/bin/sh\ncat >/dev/null\necho '{"ask": ${ask}}'\n`);
			chmodSync(path, 0o755);

			return path;
		};

		let judgeBin = judge(true);

		try {
			const hook = input =>
				spawnSync('sh', [resolve(H, tool, 'hooks', 'require-feasibility-verdict.sh')], {
					input: JSON.stringify({ session_id: 's1', turn_id: 'turn-1', ...input }),
					encoding: 'utf8',
					cwd: H,
					env: { ...env, TMPDIR: marks, STOP_JUDGE_BIN: judgeBin }
				});

			const answer = (prompt, message, active = false) => {
				hook({ hook_event_name: 'UserPromptSubmit', prompt });

				return hook({
					hook_event_name: 'Stop',
					last_assistant_message: message,
					stop_hook_active: active
				}).stdout;
			};

			const question = '훅으로 강제할 수 있는지 검토 후 보고해';

			assert.equal(answer(question, '가능합니다.\n\n근거는 아래와 같습니다.'), '');
			assert.equal(answer(question, '**불가능합니다.** 이유는 아래와 같습니다.'), '');
			for (const message of [
				'일부만 가능합니다: 선언 대조는 가능하고 필요 도구 추정은 불가능합니다.',
				'선언 대조는 가능하지만 필요 도구 추정은 불가능합니다. 상세는 아래와 같습니다.',
				'입력을 확인했습니다. 가능합니다.',
				'검토 결과는 아래와 같습니다.'
			]) {
				assert.equal(JSON.parse(answer(question, message)).decision, 'block');
				hook({
					hook_event_name: 'Stop',
					last_assistant_message: message,
					stop_hook_active: true
				});
			}

			hook({ hook_event_name: 'UserPromptSubmit', prompt: question });
			hook({
				hook_event_name: 'UserPromptSubmit',
				prompt: '이 이미지로 썸네일 바꿔'
			});
			assert.equal(
				JSON.parse(
					hook({
						hook_event_name: 'Stop',
						last_assistant_message: '검토 결과입니다.'
					}).stdout
				).decision,
				'block'
			);
			hook({
				hook_event_name: 'Stop',
				last_assistant_message: '검토 결과입니다.',
				stop_hook_active: true
			});
			hook({ hook_event_name: 'UserPromptSubmit', prompt: question });
			hook({
				hook_event_name: 'UserPromptSubmit',
				turn_id: 'turn-2',
				prompt: '이 이미지로 썸네일 바꿔'
			});
			assert.equal(
				hook({
					hook_event_name: 'Stop',
					turn_id: 'turn-2',
					last_assistant_message: '이미지를 바꿨습니다.'
				}).stdout,
				''
			);
			assert.equal(answer('가능하다/불가능하다로 대답하라고', '검토 결과입니다.'), '');
			assert.equal(answer(question, '검토 결과입니다.', true), '');

			const report =
				'<agent-message from="a1">\n  구현 가능할까? 검토 결과입니다.\n</agent-message>';

			assert.equal(answer(report, '검토 결과입니다.'), '');
			assert.equal(
				answer(
					'<pasted_content id="p1">\n이거 가능해?\n</pasted_content id="p1">\n\n-> 정리해',
					'정리했습니다.'
				),
				''
			);
			hook({ hook_event_name: 'UserPromptSubmit', prompt: question });
			hook({ hook_event_name: 'UserPromptSubmit', prompt: report });
			assert.equal(
				JSON.parse(
					hook({
						hook_event_name: 'Stop',
						last_assistant_message: '검토 결과입니다.'
					}).stdout
				).decision,
				'block'
			);
			hook({
				hook_event_name: 'Stop',
				last_assistant_message: '검토 결과입니다.',
				stop_hook_active: true
			});
			judgeBin = judge(false);
			assert.equal(answer('가능한지 웹 서치 후 가능하다면 적용해', '적용했습니다.'), '');
		} finally {
			rmSync(marks, { recursive: true, force: true });
		}
	});

	test(`${tool} 가능 여부 훅이 첫머리 판정 뒤에서 판정을 다시 쪼갠 응답을 막는다`, () => {
		const marks = mkdtempSync(join(tmpdir(), 'portfolio-feasibility-split-'));

		// 실제 LLM 대신 판정 결과(또는 고장)를 고정한 스크립트를 판정기로 씀
		const judge = (name, output) => {
			const path = join(marks, `judge-${name}.sh`);

			writeFileSync(path, `#!/bin/sh\ncat >"${marks}/seen"\n${output}\n`);
			chmodSync(path, 0o755);

			return path;
		};

		const splitJudge = judge('split', `echo '{"ask": true, "split": true}'`);
		const keepJudge = judge('keep', `echo '{"ask": true, "split": false}'`);
		const brokenJudge = judge('broken', 'exit 1');

		try {
			const answer = (judgeBin, message) => {
				writeFileSync(join(marks, 'seen'), '');

				const hook = input =>
					spawnSync('sh', [resolve(H, tool, 'hooks', 'require-feasibility-verdict.sh')], {
						input: JSON.stringify({ session_id: 's1', ...input }),
						encoding: 'utf8',
						cwd: H,
						env: { ...env, TMPDIR: marks, STOP_JUDGE_BIN: judgeBin }
					});

				hook({
					hook_event_name: 'UserPromptSubmit',
					prompt: '훅으로 강제할 수 있는지 검토 후 보고해'
				});

				const { stdout } = hook({ hook_event_name: 'Stop', last_assistant_message: message });

				// 다음 확인이 이전 표시의 영향을 받지 않게 재응답 처리로 표시를 지움
				hook({ hook_event_name: 'Stop', last_assistant_message: message, stop_hook_active: true });

				return stdout;
			};

			const split = '가능합니다. 다만 막을 수 있는 범위는 둘로 나뉩니다.';

			assert.equal(JSON.parse(answer(splitJudge, split)).decision, 'block');
			assert.ok(JSON.parse(answer(splitJudge, split)).reason.includes('다시 쪼갰습니다'));
			assert.equal(
				answer(keepJudge, '가능합니다. LLM 판정이라 일부는 오탐이 생길 수 있습니다.'),
				''
			);
			assert.equal(answer(splitJudge, '가능합니다. LLM 판정이라 오탐이 생길 수 있습니다.'), '');
			assert.equal(answer(brokenJudge, split), '');
			for (const message of [
				'가능합니다. A는 가능하지만 B는 불가능합니다.',
				'불가능합니다. A는 불가능하지만 B는 가능합니다.'
			]) {
				assert.equal(JSON.parse(answer(splitJudge, message)).decision, 'block');
			}

			for (const message of ['가능합니다. A도 가능합니다.', '불가능합니다. A도 불가능합니다.']) {
				assert.equal(answer(splitJudge, message), '');
				assert.equal(readFileSync(join(marks, 'seen'), 'utf8'), '');
			}

			const long = `가능합니다. ${'배경 설명입니다. '.repeat(400)}A는 가능하지만 B는 불가능합니다. 후속 문맥입니다.`;

			assert.equal(JSON.parse(answer(splitJudge, long)).decision, 'block');

			const seen = readFileSync(join(marks, 'seen'), 'utf8');

			assert.ok(seen.includes('B는 불가능합니다. 후속 문맥입니다.'));
			assert.ok(seen.includes('[검사 후보 주변 문맥]'));
		} finally {
			rmSync(marks, { recursive: true, force: true });
		}
	});

	test(`${tool} 확인 질문 훅도 첫머리 판정 뒤에서 판정을 다시 쪼갠 응답을 막는다`, () => {
		const marks = mkdtempSync(join(tmpdir(), 'portfolio-confirmation-split-'));

		// 실제 LLM 대신 판정 결과를 고정한 스크립트를 판정기로 씀
		const judge = (name, output) => {
			const path = join(marks, `judge-${name}.sh`);

			writeFileSync(path, `#!/bin/sh\ncat >"${marks}/seen"\n${output}\n`);
			chmodSync(path, 0o755);

			return path;
		};

		const splitJudge = judge('split', `echo '{"ask": true, "split": true}'`);
		const keepJudge = judge('keep', `echo '{"ask": true, "split": false}'`);

		try {
			const answer = (judgeBin, message) => {
				const hook = input =>
					spawnSync('sh', [resolve(H, tool, 'hooks', 'require-feasibility-verdict.sh')], {
						input: JSON.stringify({ session_id: 's1', ...input }),
						encoding: 'utf8',
						cwd: H,
						env: { ...env, TMPDIR: marks, STOP_JUDGE_BIN: judgeBin }
					});

				hook({ hook_event_name: 'UserPromptSubmit', prompt: '한계가 있는데 강제 가능한 것 맞음?' });

				const { stdout } = hook({ hook_event_name: 'Stop', last_assistant_message: message });

				hook({ hook_event_name: 'Stop', last_assistant_message: message, stop_hook_active: true });

				return stdout;
			};

			const split = '아니요. 정확히는 일부만 강제할 수 있습니다.';

			assert.equal(JSON.parse(answer(splitJudge, split)).decision, 'block');
			assert.ok(JSON.parse(answer(splitJudge, split)).reason.includes('다시 쪼갰습니다'));
			assert.equal(answer(keepJudge, split), '');
			assert.equal(answer(splitJudge, '아니요. 라벨을 바꿔 쓰면 놓칠 수 있습니다.'), '');
		} finally {
			rmSync(marks, { recursive: true, force: true });
		}
	});

	test(`${tool} 판정 훅이 transcript에서 이번 턴 첫 응답을 판정 대상으로 본다`, () => {
		const marks = mkdtempSync(join(tmpdir(), 'portfolio-feasibility-first-'));

		// 실제 LLM 대신 판정 결과를 고정하고, 호출 여부를 seen 파일로 남기는 스크립트를 판정기로 씀
		const judgeBin = join(marks, 'judge.sh');

		writeFileSync(
			judgeBin,
			`#!/bin/sh\ncat >"${marks}/seen"\necho '{"ask": true, "split": true}'\n`
		);
		chmodSync(judgeBin, 0o755);

		// Claude 형식(type·message)과 Codex 형식(payload.role)을 모두 만들어 같은 판정이 나오는지 봄
		const claudeEntry = (role, text) =>
			role === 'tool'
				? { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }
				: { type: role, message: { content: [{ type: 'text', text }] } };

		const codexEntry = (role, text) =>
			role === 'tool'
				? { type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } }
				: {
						type: 'response_item',
						payload: {
							role,
							content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }]
						}
					};

		try {
			const answer = (format, prompt, blocks) => {
				const transcript = join(marks, 'transcript.jsonl');

				const turns = [
					['user', prompt],
					...blocks.flatMap((text, i) =>
						i ? [['tool'], ['assistant', text]] : [['assistant', text]]
					)
				];

				writeFileSync(
					transcript,
					turns.map(([role, text]) => JSON.stringify(format(role, text))).join('\n')
				);
				writeFileSync(join(marks, 'seen'), '');

				const hook = input =>
					spawnSync('sh', [resolve(H, tool, 'hooks', 'require-feasibility-verdict.sh')], {
						input: JSON.stringify({ session_id: 's1', transcript_path: transcript, ...input }),
						encoding: 'utf8',
						cwd: H,
						env: { ...env, TMPDIR: marks, STOP_JUDGE_BIN: judgeBin }
					});

				hook({ hook_event_name: 'UserPromptSubmit', prompt });

				const { stdout } = hook({ hook_event_name: 'Stop', last_assistant_message: blocks.at(-1) });

				// 다음 확인이 이전 표시의 영향을 받지 않게 재응답 처리로 표시를 지움
				hook({
					hook_event_name: 'Stop',
					last_assistant_message: blocks.at(-1),
					stop_hook_active: true
				});

				return stdout;
			};

			const confirm = '이 브랜치 병합됐나요?';

			if (tool === '.codex') {
				const question = '두 Stop 훅의 신뢰 기록을 갱신할까요?';

				const reply = (text, prefix = '') =>
					'<send_user_message_question_reply>' +
					prefix +
					JSON.stringify([{ answer: text, question }]) +
					'</send_user_message_question_reply>';

				assert.equal(answer(codexEntry, reply('신뢰 기록 2건 승인해'), ['갱신했습니다.']), '');
				assert.equal(readFileSync(join(marks, 'seen'), 'utf8'), '');
				assert.equal(
					answer(codexEntry, reply('이 브랜치 병합됐나요?', 'user: '), ['네. 병합됐습니다.']),
					''
				);
				assert.equal(
					JSON.parse(answer(codexEntry, reply('이 브랜치 병합됐나요?'), ['상태를 확인했습니다.']))
						.decision,
					'block'
				);
				assert.doesNotMatch(readFileSync(join(marks, 'seen'), 'utf8'), /신뢰 기록을 갱신할까요/);
			}

			assert.equal(answer(claudeEntry, '가능한 방법은 확인했나요?', ['네. 확인했습니다.']), '');
			assert.equal(answer(codexEntry, '확인했습니까', ['네. 확인했습니다.']), '');

			const feasible = '훅으로 강제할 수 있나요?';

			for (const format of [claudeEntry, codexEntry]) {
				assert.equal(
					answer(format, confirm, ['네. 병합됐습니다.', 'T05 병합을 이어서 진행합니다.']),
					''
				);
				assert.equal(
					answer(format, confirm, ['네, 맞습니다. 병합됐습니다.', '진행 중입니다.']),
					''
				);
				assert.equal(
					JSON.parse(answer(format, confirm, ['확인해 보겠습니다.', '네. 병합됐습니다.'])).decision,
					'block'
				);
				assert.equal(
					JSON.parse(answer(format, confirm, ['네, 확인해 보겠습니다.', '병합됐습니다.'])).decision,
					'block'
				);
				assert.equal(
					JSON.parse(
						answer(format, feasible, ['가능합니다. 근거는 아래와 같습니다.', 'B는 불가능합니다.'])
					).decision,
					'block'
				);
				assert.equal(
					answer(format, feasible, [
						'가능합니다. 근거는 아래와 같습니다.',
						'일부는 아직 남았습니다.'
					]),
					''
				);
				assert.equal(readFileSync(join(marks, 'seen'), 'utf8'), '');

				const split = answer(format, feasible, [
					`가능합니다. 경우에 따라 조건이 있습니다. ${'배경 설명입니다. '.repeat(350)}`,
					'일부만 가능합니다. B는 불가능합니다.'
				]);

				assert.equal(JSON.parse(split).decision, 'block');
				assert.match(readFileSync(join(marks, 'seen'), 'utf8'), /B는 불가능합니다/);
			}
		} finally {
			rmSync(marks, { recursive: true, force: true });
		}
	});

	test(`${tool} 판정 훅이 작업 중 보낸 질문 뒤의 첫 응답을 판정 대상으로 본다`, () => {
		const marks = mkdtempSync(join(tmpdir(), 'portfolio-feasibility-queued-'));
		const judgeBin = join(marks, 'judge.sh');

		writeFileSync(judgeBin, `#!/bin/sh\ncat >/dev/null\necho '{"ask": true, "split": false}'\n`);
		chmodSync(judgeBin, 0o755);

		const confirm = '하네스 커밋은 규칙상 기능 브랜치에서 만들어졌습니다?';
		const text = (type, value) => ({ type, message: { content: [{ type: 'text', text: value }] } });

		// 작업 중 메시지는 user 항목이 아니라 queued_command 첨부로 기록됨
		const queued = prompt => ({
			type: 'attachment',
			attachment: { type: 'queued_command', prompt, origin: { kind: 'human' } }
		});

		try {
			const answer = (queuedPrompt, reply) => {
				const transcript = join(marks, 'transcript.jsonl');

				const entries = [
					text('user', '하네스 커밋이 왜 여기 있어'),
					text('assistant', '커밋이 이 브랜치에 쌓인 이유는 두 가지입니다.'),
					queued(queuedPrompt),
					text('assistant', reply)
				];

				writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

				const hook = input =>
					spawnSync('sh', [resolve(H, tool, 'hooks', 'require-feasibility-verdict.sh')], {
						input: JSON.stringify({ session_id: 's1', transcript_path: transcript, ...input }),
						encoding: 'utf8',
						cwd: H,
						env: { ...env, TMPDIR: marks, STOP_JUDGE_BIN: judgeBin }
					});

				hook({ hook_event_name: 'UserPromptSubmit', prompt: confirm });

				const { stdout } = hook({ hook_event_name: 'Stop', last_assistant_message: reply });

				hook({ hook_event_name: 'Stop', last_assistant_message: reply, stop_hook_active: true });

				return stdout;
			};

			assert.equal(answer(confirm, '아니요. 규칙 때문이 아닙니다.'), '');
			assert.equal(JSON.parse(answer(confirm, '경위를 설명드리겠습니다.')).decision, 'block');
			assert.equal(
				JSON.parse(
					answer(`<agent-message>${confirm}</agent-message>`, '아니요. 규칙 때문이 아닙니다.')
				).decision,
				'block'
			);
			// 표시만 남고 아직 전달되지 않은 작업 중 질문으로는 막지 않음
			assert.equal(answer('다른 작업 지시', '경위를 설명드리겠습니다.'), '');
		} finally {
			rmSync(marks, { recursive: true, force: true });
		}
	});
}

test('.claude 청사진 훅이 harness-lab 흐름에서 화면에 보인 청사진 없는 승인 질문 창만 막는다', () => {
	withTmp('harness-blueprint-ask-', tmp => {
		const transcript = join(tmp, 'transcript.jsonl');

		const skill = {
			type: 'assistant',
			message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'harness-lab' } }] }
		};

		const user = text => ({ type: 'user', message: { content: text } });

		const text = value => ({
			type: 'assistant',
			message: { content: [{ type: 'text', text: value }] }
		});

		const ask = (entries, question = '이 청사진대로 적용할까요?', extra = {}) => {
			writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

			return spawnSync(
				'sh',
				[resolve(H, '.claude/hooks/require-blueprint-before-harness-approval.sh')],
				{
					input: JSON.stringify({
						hook_event_name: 'PreToolUse',
						tool_name: 'AskUserQuestion',
						tool_input: { questions: [{ question }] },
						transcript_path: transcript,
						...extra
					}),
					encoding: 'utf8'
				}
			).status;
		};

		assert.equal(ask([user('훅 수정해'), skill]), 2);
		assert.equal(
			ask([user('훅 수정해'), skill, text('<harness-plan>{}</harness-plan>'), user('ㄱㄱ')]),
			0
		);
		assert.equal(
			ask([user('훅 수정해'), skill], '<harness-plan>{}</harness-plan> 이 청사진대로 적용할까요?'),
			0
		);
		assert.equal(ask([user('훅 수정해'), skill], '어느 범위까지 볼까요?'), 0);
		assert.equal(ask([user('작업해')]), 0);
		assert.equal(ask([user('훅 수정해'), skill, user('a'), user('b'), user('c')]), 0);
		assert.equal(ask([user('훅 수정해'), skill], undefined, { agent_id: 'sub' }), 0);

		// 질문 창과 같은 응답의 본문은 진행 요약으로 바뀔 수 있어 화면에 보인 글로 보지 않음
		assert.equal(ask([user('훅 수정해'), skill, text('<harness-plan>{}</harness-plan>')]), 2);

		// 도구 호출과 같은 메시지(message.id)의 텍스트도 제외
		const withTool = (id, value) => [
			{ type: 'assistant', message: { id, content: [{ type: 'text', text: value }] } },
			{
				type: 'assistant',
				message: { id, content: [{ type: 'tool_use', name: 'Bash', input: {} }] }
			},
			{ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }
		];

		assert.equal(
			ask([
				user('훅 수정해'),
				skill,
				...withTool('m1', '<harness-plan>{}</harness-plan>'),
				user('ㄱㄱ')
			]),
			2
		);

		// 본문이 태그를 언급만 하거나 없는 계획 파일을 참조하면 청사진으로 보지 않음
		assert.equal(
			ask([user('훅 수정해'), skill, text('먼저 <harness-plan> 블록을 씁니다'), user('ㄱㄱ')]),
			2
		);
		assert.equal(
			ask([
				user('훅 수정해'),
				skill,
				text(
					`<harness-plan-file path="/tmp/none-plan.json" sha256="${'a'.repeat(64)}"/> harness/a.sh`
				),
				user('ㄱㄱ')
			]),
			2
		);

		// 계획 파일 참조는 해시가 맞고 변경 파일 경로가 화면에 보인 글에 모두 있을 때만 통과
		const planPath = join(tmp, 'plan.json');

		const plan = JSON.stringify({
			skill: 'harness-lab',
			root: tmp,
			changes: [
				{ before_sha256: { 'harness/a.sh': 'absent', 'harness/b.mjs': 'absent' }, edit_sha256: 'x' }
			]
		});

		writeFileSync(planPath, plan);

		const ref = `<harness-plan-file path="${planPath}" sha256="${createHash('sha256').update(plan).digest('hex')}"/>`;

		assert.equal(ask([user('훅 수정해'), skill], `승인할까요? ${ref}`), 2);
		assert.equal(
			ask([user('훅 수정해'), skill], `harness/a.sh만 고치는 청사진을 승인할까요? ${ref}`),
			2
		);
		assert.equal(
			ask(
				[user('훅 수정해'), skill],
				`harness/a.sh와 harness/b.mjs를 고치는 청사진을 승인할까요? ${ref}`
			),
			0
		);
		assert.equal(
			ask(
				[user('훅 수정해'), skill, text('변경 파일: harness/a.sh, harness/b.mjs'), user('ㄱㄱ')],
				`승인할까요? ${ref}`
			),
			0
		);
		assert.equal(
			ask(
				[
					user('훅 수정해'),
					skill,
					...withTool('m2', '변경 파일: harness/a.sh, harness/b.mjs'),
					user('ㄱㄱ')
				],
				`승인할까요? ${ref}`
			),
			2
		);
		assert.equal(
			ask(
				[user('훅 수정해'), skill],
				`harness/a.sh와 harness/b.mjs 승인할까요? <harness-plan-file path="${planPath}" sha256="${'0'.repeat(64)}"/>`
			),
			2
		);
	});
});

test('.claude 판정 훅이 확인 미룸을 한 번 막고 질문 창 직접 입력을 판정 대상에 넣는다', () => {
	const dir = mkdtempSync(join(tmpdir(), 'portfolio-judge-'));

	try {
		const seen = join(dir, 'prompt.txt');
		const judgeBin = join(dir, 'judge.sh');

		writeFileSync(judgeBin, `#!/bin/sh\ncat > "${seen}"\necho '{"ok": true}'\n`);
		chmodSync(judgeBin, 0o755);

		const transcript = join(dir, 'transcript.jsonl');

		const question = {
			question: '주기는?',
			multiSelect: false,
			options: [{ label: '3초' }, { label: '5초' }]
		};

		const answer = value => ({
			type: 'user',
			message: { content: [{ type: 'tool_result', content: value }] },
			toolUseResult: { questions: [question], answers: { '주기는?': value } }
		});

		const prompt = { type: 'user', uuid: 'u1', message: { content: '진행해' } };

		const stop = (message, session, ...entries) => {
			rmSync(seen, { force: true });
			writeFileSync(
				transcript,
				[prompt, ...entries].map(entry => JSON.stringify(entry)).join('\n')
			);

			return spawnSync('sh', [resolve(H, '.claude/hooks/block-unverified-claims.sh')], {
				input: JSON.stringify({
					last_assistant_message: message,
					transcript_path: transcript,
					session_id: session
				}),
				encoding: 'utf8',
				cwd: H,
				env: { ...env, TMPDIR: dir, STOP_JUDGE_BIN: judgeBin }
			}).stdout;
		};

		const deferred = '`/cd` 후 동작은 미시험입니다.';

		assert.equal(JSON.parse(stop(deferred, 's1')).decision, 'block');
		assert.equal(existsSync(seen), false);
		assert.equal(stop(deferred, 's1'), '');
		assert.equal(existsSync(seen), true);

		assert.equal(stop('권한이 없어 확인하지 못했습니다.', 's2'), '');
		assert.equal(
			stop(
				'권한이 거부되어 배포 상태를 아직 확인하지 않았습니다. 읽기 권한이 생기면 배포 콘솔에서 확인합니다.',
				's12'
			),
			''
		);
		assert.equal(
			JSON.parse(stop('제가 삭제 범위를 결정했지만 배포 상태는 아직 확인하지 않았습니다.', 's13'))
				.decision,
			'block'
		);
		assert.equal(
			stop('확인하지 않은 이유는 주석 한 줄을 결론으로 받아들였기 때문입니다.', 's6'),
			''
		);
		assert.equal(stop('그래서 피그마대로가 어떤 화면을 뜻하는지 확정할 수 없습니다.', 's7'), '');
		assert.ok(readFileSync(seen, 'utf8').includes('가장 마지막 결과를 기준으로'));
		assert.ok(readFileSync(seen, 'utf8').includes('응답자 자신의 판단 경위'));
		assert.equal(
			JSON.parse(stop('아직 시험하지 않았기 때문에 확정할 수 없습니다.', 's8')).decision,
			'block'
		);
		assert.equal(JSON.parse(stop('이유는 아직 시험하지 않았습니다.', 's9')).decision, 'block');
		assert.equal(stop('`확인하지 않았습니다` 표현을 막습니다.', 's3'), '');

		stop('답했습니다.', 's4', answer('왜 3초임?'));
		assert.ok(readFileSync(seen, 'utf8').includes('왜 3초임?'));
		stop('답했습니다.', 's5', answer('5초'));
		assert.ok(!readFileSync(seen, 'utf8').split('[이번 턴 도구 기록]')[0].includes('\n5초\n'));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('.claude 판정 훅이 사유에 통과가 포함되어도 차단 판정 필드를 따른다', () => {
	withTmp('portfolio-judge-', tmp => {
		const judgeBin = join(tmp, 'judge.sh');
		const transcript = join(tmp, 'transcript.jsonl');

		writeFileSync(
			transcript,
			`${JSON.stringify({ type: 'user', uuid: 'u1', message: { content: '보고해' } })}\n`
		);

		const stop = (reason, session) => {
			writeFileSync(
				judgeBin,
				`#!/bin/sh\ncat >/dev/null\necho '{"ok": false, "reason": "${reason}"}'\n`
			);
			chmodSync(judgeBin, 0o755);

			return spawnSync('sh', [resolve(H, '.claude/hooks/block-unverified-claims.sh')], {
				input: JSON.stringify({
					session_id: session,
					transcript_path: transcript,
					last_assistant_message: '노드는 29:9687입니다.'
				}),
				encoding: 'utf8',
				cwd: H,
				env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judgeBin }
			}).stdout;
		};

		assert.equal(
			JSON.parse(stop('도구 결과로 뒷받침되므로 통과 대상이다.', 's1')).decision,
			'block'
		);
		assert.equal(
			JSON.parse(stop('노드 ID 근거가 없습니다. 파일을 읽고 다시 답하세요.', 's2')).decision,
			'block'
		);
	});
});

test('클로드 리뷰 누락 훅이 위반을 검출한다', {
	skip: !existsSync(join(H, '.claude/hooks/require-coderabbit-run.sh'))
}, () => {
	assert.equal(
		run('.claude', 'require-coderabbit-run', {
			tool_name: 'Write',
			tool_input: {
				file_path: 'artifacts/task-team/code-review-1.md',
				content: '# 검토 결과'
			}
		}).status,
		2
	);
	assert.equal(
		run('.claude', 'require-coderabbit-run', {
			tool_name: 'Write',
			tool_input: {
				file_path: 'artifacts/task-team/code-review-1.md',
				content: '## CodeRabbit 교차검토\n미실행: 인증 실패'
			}
		}).status,
		0
	);
});

test('클로드 영어 응답 훅이 위반을 검출한다', () => {
	const stop = run('.claude', 'require-korean-response', {
		last_assistant_message:
			'This response describes the complete implementation and verification results in English.'
	});

	assert.equal(JSON.parse(stop.stdout).decision, 'block');
	assert.equal(
		run('.claude', 'require-korean-response', {
			last_assistant_message: '검증 결과를 확인했습니다.'
		}).stdout.trim(),
		''
	);
});

test('코덱스 어댑터가 apply_patch와 spawn_agent 입력을 같은 훅 판정으로 변환한다', () => {
	const adapt = (hook, input, cwd = H) =>
		spawnSync('node', [resolve(H, '.codex/hooks/codex-tool-adapter.mjs'), hook], {
			cwd,
			input: JSON.stringify(input),
			encoding: 'utf8',
			env: { ...env, TMPDIR: marks, CLAUDE_PROJECT_DIR: cwd }
		});

	const patch = body => ({
		tool_name: 'apply_patch',
		tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch` }
	});

	assert.equal(
		adapt(
			'block-em-dash-in-source',
			patch('*** Add File: src/app/sample.ts\n+export const v = "bad — text";')
		).status,
		2
	);
	assert.equal(
		adapt(
			'block-em-dash-in-source',
			patch(
				'*** Update File: src/app/sample.ts\n@@\n-export const v = "a";\n+export const v = "bad — text";'
			)
		).status,
		2
	);
	assert.equal(
		adapt(
			'block-em-dash-in-source',
			patch('*** Add File: src/app/sample.ts\n+export const v = "정상";')
		).status,
		0
	);
	assert.equal(
		adapt(
			'block-comment-line-wrap',
			patch('*** Add File: src/app/sample.ts\n+// 캐시 키는\n+// 세션과 경로로 구성함')
		).status,
		2
	);

	const session = `report-gate-adapter-${process.pid}`;

	run('.codex', 'confirm-edit-on-report-request', {
		hook_event_name: 'UserPromptSubmit',
		session_id: session,
		prompt: '훅 강제 필요한지 판단하여 보고해'
	});

	const gated = adapt('confirm-edit-on-report-request', {
		hook_event_name: 'PreToolUse',
		session_id: session,
		...patch('*** Delete File: /repo/src/app/page.tsx')
	});

	assert.equal(JSON.parse(gated.stdout).hookSpecificOutput.permissionDecision, 'deny');

	const stop = run('.codex', 'require-korean-response', {
		last_assistant_message:
			'This response describes the complete implementation and verification results in English.'
	});

	assert.equal(JSON.parse(stop.stdout).decision, 'block');
});

test('AskUserQuestion 직접 입력 답변 뒤 같은 응답의 재질문을 차단하고 새 메시지 뒤에는 허용한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-ask-hook-'));

	try {
		const transcript = join(fixture, 'transcript.jsonl');

		const answer = value => ({
			type: 'user',
			message: { content: [{ type: 'tool_result', content: 'answered' }] },
			toolUseResult: {
				questions: [
					{
						question: 'Preview 지원?',
						multiSelect: false,
						options: [{ label: '지원, DB 공유' }, { label: '미지원' }]
					}
				],
				answers: { 'Preview 지원?': value }
			}
		});

		const prompt = { type: 'user', message: { content: '나머지 질문해' } };

		const decide = (...entries) => {
			writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

			const { stdout } = run('.claude', 'block-reask-after-free-text-answer', {
				transcript_path: transcript
			});

			return stdout.trim() ? JSON.parse(stdout).hookSpecificOutput.permissionDecision : 'allow';
		};

		assert.equal(decide(prompt, answer('best practice가 뭔데?')), 'deny');
		assert.equal(decide(prompt, answer('이 방식이 더 나은 건가')), 'deny');
		assert.equal(decide(prompt, answer('URL은 https://example.com/?preview=1로 설정해')), 'allow');

		const selected = answer('지원, DB 공유?, 미지원');

		selected.toolUseResult.questions[0].multiSelect = true;
		selected.toolUseResult.questions[0].options[0].label += '?';
		assert.equal(decide(prompt, selected), 'allow');
		assert.equal(decide(prompt, answer('지원, DB 공유')), 'allow');
		// 질문 후보가 없는 직접 입력(작업 지시)은 허용
		assert.equal(
			decide(prompt, answer('feat. 티켓 번호는 발급되지 않았어. 임시 브랜치 생성해')),
			'allow'
		);
		assert.equal(decide(prompt, answer('지시대로 할게\n이거 왜 3초임')), 'deny');
		assert.equal(decide(answer('best practice가 뭔데?'), prompt), 'allow');
		// 질문이 아닌 지시형 직접 입력은 차단하지 않고, 물음표 없는 의문형은 차단
		assert.equal(
			decide(prompt, answer('ip 주소 사용하되, 주소를 환경변수로 관리할 수 있도록 해')),
			'allow'
		);
		assert.equal(decide(prompt, answer('이건 무슨 소리임')), 'deny');
		assert.equal(decide(prompt, answer('운영 먼저 할까요')), 'deny');

		// subagent의 수정은 사용자 답변과 무관하므로 허용
		writeFileSync(
			transcript,
			[prompt, answer('왜 3초임?')].map(entry => JSON.stringify(entry)).join('\n')
		);
		assert.equal(
			run('.claude', 'block-reask-after-free-text-answer', {
				transcript_path: transcript,
				tool_name: 'Edit',
				agent_id: 'a1'
			}).stdout.trim(),
			''
		);
		assert.ok(
			JSON.parse(readFileSync(resolve(H, '.claude/settings.json'), 'utf8')).hooks.PreToolUse.some(
				({ matcher, hooks }) =>
					(matcher ?? '').split('|').includes('Edit') &&
					hooks.some(({ command }) => command.includes('block-reask-after-free-text-answer'))
			)
		);

		// 다른 세션·subagent 메시지로 시작한 새 턴에서도 재질문 허용
		const peer = {
			type: 'user',
			isMeta: true,
			origin: { kind: 'peer' },
			message: { content: 'Another Claude session sent a message:' }
		};

		assert.equal(decide(answer('best practice가 뭔데?'), peer), 'allow');

		// 줄이 4095바이트를 넘고 라벨의 한글이 읽기 경계에 걸려도 선택지 답변은 허용
		const padded = pad => {
			const entry = answer('미지원인가?');

			entry.toolUseResult.questions[0].options[1].label = '미지원인가?';

			return { pad, ...entry };
		};

		const start =
			Buffer.from(JSON.stringify(padded(''))).indexOf('"label":"미지원인가?"') +
			Buffer.byteLength('"label":"미');

		for (const shift of [0, 1, 2]) {
			assert.equal(decide(prompt, padded('a'.repeat(4093 - start + shift))), 'allow');
		}
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test('결정 질문 경로 훅이 질문 창 없이 텍스트로 쓴 결정 질문만 차단한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-ask-tool-hook-'));

	try {
		const transcript = join(fixture, 'transcript.jsonl');

		const prompt = { type: 'user', message: { content: '이어서 해' } };

		const answered = {
			type: 'user',
			message: { content: [{ type: 'tool_result', content: 'answered' }] },
			toolUseResult: { questions: [], answers: { 'D-01?': '확대 없음' } }
		};

		const denied = {
			type: 'user',
			message: { content: [{ type: 'tool_result', content: 'hook error', is_error: true }] },
			toolUseResult: 'Error: PreToolUse:AskUserQuestion hook error'
		};

		const decide = (message, ...entries) => {
			writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

			const { stdout } = run('.claude', 'require-ask-tool-for-decisions', {
				transcript_path: transcript,
				last_assistant_message: message
			});

			return stdout.trim() ? JSON.parse(stdout).decision : 'allow';
		};

		const question = 'D-13은 기획서와 Figma 중 어느 쪽으로 할까요?';

		assert.equal(decide(question, prompt), 'block');
		assert.equal(decide('남은 결정을 정해 주세요.', prompt), 'block');
		assert.equal(decide('사용할 티켓 번호(또는 브랜치명)를 알려주세요.', prompt), 'allow');
		assert.equal(decide('두 방식 중 어느 쪽으로 할지 알려주세요.', prompt), 'block');
		assert.equal(decide(question, prompt, answered), 'allow');
		assert.equal(decide(question, prompt, denied), 'block');
		assert.equal(decide(question, answered, prompt), 'block');
		assert.equal(decide('남은 결정은 다음 메시지 후 질문 창으로 여쭙겠습니다.', prompt), 'allow');
		assert.equal(
			decide('승인해 주시면 적용합니다. 다음 메시지 후 질문 창으로 묻겠습니다.', prompt),
			'allow'
		);
		assert.equal(decide('어느 쪽으로 진행할지 다음 문장에 알려 주세요.', prompt), 'block');
		assert.equal(decide('오류 메시지를 알려 주세요.', prompt), 'allow');
		assert.equal(decide('> 어느 쪽으로 할까요?\n\n인용한 질문에 답합니다.', prompt), 'allow');
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test('재질문 차단이 풀린 상태에서 질문을 다음 메시지로 미룬 응답만 차단한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-defer-ask-hook-'));

	try {
		const transcript = join(fixture, 'transcript.jsonl');

		// 질문·답변 요구 턴은 미루기를 허용하므로 차단 사례는 작업 지시 메시지로 확인
		const prompt = { type: 'user', message: { content: '나머지 결정 진행해' } };

		const peer = {
			type: 'user',
			isMeta: true,
			origin: { kind: 'peer' },
			message: { content: 'Another Claude session sent a message:' }
		};

		const freeText = {
			type: 'user',
			message: { content: [{ type: 'tool_result', content: 'answered' }] },
			toolUseResult: {
				questions: [{ question: 'R-05?', multiSelect: false, options: [{ label: '닫기' }] }],
				answers: { 'R-05?': '레퍼런스는 확인 해봤어?' }
			}
		};

		const defer = '남은 결정은 다음 메시지를 받은 뒤 질문 창으로 묻겠습니다.';

		const decide = (message, ...entries) => {
			writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

			const { stdout } = spawnSync(
				'sh',
				[resolve(H, '.claude', 'hooks', 'block-reask-after-free-text-answer.sh'), 'stop'],
				{
					input: JSON.stringify({ transcript_path: transcript, last_assistant_message: message }),
					encoding: 'utf8'
				}
			);

			return stdout.trim() ? JSON.parse(stdout).decision : 'allow';
		};

		assert.equal(decide(defer, prompt), 'block');
		assert.equal(decide('다음 메시지에서는 질문 없이 보고하겠습니다.', prompt), 'allow');
		assert.equal(decide(defer, prompt, freeText), 'allow');
		assert.equal(decide(defer, prompt, freeText, peer), 'block');
		assert.equal(
			decide(defer, prompt, {
				...freeText,
				toolUseResult: {
					...freeText.toolUseResult,
					answers: { 'R-05?': '닫기 대신 유지하도록 해' }
				}
			}),
			'block'
		);
		assert.equal(decide(`> ${defer}\n\n인용한 문장에 답합니다.`, prompt), 'allow');
		// 질문이나 답변 요구에 답한 턴은 질문 창을 다음 턴으로 미뤄도 허용
		assert.equal(
			decide(defer, { type: 'user', message: { content: '확인하고 다시 답변해' } }),
			'allow'
		);
		// 작업 뒤 결과 보고를 요구하는 지시는 질문이 아니라 미루기를 계속 막음
		assert.equal(
			decide(defer, {
				type: 'user',
				message: { content: '메모리 업데이트하고 훅으로 강제할 수 있는지 검토 후 보고해' }
			}),
			'block'
		);
		assert.equal(
			decide(defer, {
				type: 'user',
				message: { content: [{ type: 'text', text: '왜 대답 안하고 질문부터 함?' }] }
			}),
			'allow'
		);
		// 붙여 넣은 내용 안의 질문은 사용자 질문으로 보지 않음
		assert.equal(
			decide(defer, {
				type: 'user',
				message: {
					content: '<pasted_content id="p">왜 그랬나요?</pasted_content id="p">\n메모리 업데이트해'
				}
			}),
			'block'
		);

		// 질문 응답 훅은 PreToolUse 시점에 같은 응답의 답을 볼 수 없어 Stop에만 등록
		const { hooks } = JSON.parse(readFileSync(resolve(H, '.claude', 'settings.json'), 'utf8'));

		const registered = event =>
			hooks[event].some(group =>
				group.hooks.some(({ command }) => command.includes('require-answer-before-edit'))
			);

		assert.equal(registered('PreToolUse'), false);
		assert.equal(registered('Stop'), true);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 실행 예고 훅이 대기 조건 없는 실행 서술로 끝난 응답만 차단한다`, () => {
		const decide = message => {
			const { stdout } = run(tool, 'require-execution-for-declared-step', {
				last_assistant_message: message
			});

			return stdout.trim() ? JSON.parse(stdout).decision : 'allow';
		};

		assert.equal(
			decide('경로를 기록했습니다.\n\n다음은 T04로, 구현 담당자를 투입해 구현을 시작합니다.'),
			'block'
		);
		assert.equal(decide('보고가 오면 이어서 진행하겠습니다.'), 'allow');
		assert.equal(decide('구현 담당자를 투입했고, 지금 구현을 진행 중입니다.'), 'allow');
		if (tool === '.codex') {
			assert.equal(decide('남은 검증을 계속 하겠습니다.'), 'block');
			assert.equal(decide('스크립트는 중단된 작업을 재개합니다.'), 'allow');
		}

		assert.equal(decide('> 구현을 시작합니다\n\n인용한 문장에 답합니다.'), 'allow');
		assert.equal(
			decide('미리보기입니다.\n\n승인하시면 `git commit --amend`를 실행합니다.'),
			'allow'
		);
		assert.equal(
			decide('삭제가 끝나면 지난 응답에서 말씀드린 1~4단계를 이어서 진행합니다.'),
			'allow'
		);
		assert.equal(decide('적용할 항목을 지정해 주시면 그 절차로 진행하겠습니다.'), 'allow');
		for (const noun of ['화면', '장면', '측면', '단면', '평면']) {
			assert.equal(decide(`공정 현황 ${noun} 구현을 시작합니다.`), 'block');
		}
	});
}

test('코덱스 실행 예고 훅은 마지막 문단의 이어가기 약속만 차단한다', () => {
	const decide = (message, extra = {}) => {
		const result = run('.codex', 'require-execution-for-declared-step', {
			last_assistant_message: message,
			...extra
		});

		assert.equal(result.status, 0, result.stderr);

		return result.stdout.trim() ? JSON.parse(result.stdout).decision : 'allow';
	};

	for (const message of [
		'진단을 이어가겠습니다.',
		'이어서 가겠습니다.',
		'진단을 이어갑니다.',
		'계속하겠습니다.',
		'재개하겠습니다.',
		'gh로 확인 가능한 진단을 이어가겠습니다. 현재 원인은 확정하지 못했습니다.'
	])
		assert.equal(decide(message), 'block');

	for (const message of [
		'보고가 오면 이어가겠습니다.',
		'확인이 끝나면 계속하겠습니다.',
		'진단을 이어갔습니다.',
		'> 진단을 이어가겠습니다.\n\n인용입니다.',
		'`이어가겠습니다`를 탐지합니다.',
		'진단을 이어가겠습니다.\n\n검토 결과 이 계획은 취소했습니다.'
	])
		assert.equal(decide(message), 'allow');

	assert.equal(decide('이어가겠습니다.', { stop_hook_active: true }), 'allow');
	assert.equal(decide('이어가겠습니다.', { agent_id: 'worker' }), 'allow');
});

const withTmp = (prefix, body) => {
	const tmp = mkdtempSync(join(tmpdir(), prefix));

	try {
		return body(tmp);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
};

const runIn = (tool, hook, input, tmp) =>
	spawnSync('sh', [resolve(H, tool, 'hooks', `${hook}.sh`)], {
		input: JSON.stringify({ session_id: 's1', ...input }),
		encoding: 'utf8',
		cwd: H,
		env: { ...env, TMPDIR: tmp }
	});

test('.claude 메모리 훅이 작업 중 메시지 뒤에 묻힌 저장 요청을 인정하고 뒤의 부정 표현을 따른다', () => {
	withTmp('portfolio-memory-', tmp => {
		const transcript = join(tmp, 'transcript.jsonl');

		const save = messages => {
			writeFileSync(
				transcript,
				messages
					.map((prompt, index) =>
						JSON.stringify(
							index === 0
								? { type: 'user', message: { role: 'user', content: prompt } }
								: { type: 'attachment', attachment: { type: 'queued_command', prompt } }
						)
					)
					.join('\n')
			);

			return runIn(
				'.claude',
				'require-memory-request',
				{
					hook_event_name: 'PreToolUse',
					tool_name: 'Write',
					tool_input: { file_path: '/home/u/.claude/projects/p/memory/a.md' },
					transcript_path: transcript
				},
				tmp
			).status;
		};

		assert.equal(save(['메모리 업데이트해', '이것도 오탐임?']), 0);
		assert.equal(save(['이것도 오탐임?', '메모리 업데이트해', '그리고 이건 왜 그래?']), 0);
		assert.equal(save(['메모리 업데이트해', '메모리 저장하지 마']), 2);
		assert.equal(save(['이것도 오탐임?']), 2);

		// 도구 거부·오류 결과는 toolUseResult가 문자열로 기록됨
		const rejected = JSON.stringify({
			type: 'user',
			toolUseResult: 'Error: rejected',
			message: { role: 'user', content: [{ type: 'tool_result', content: 'rejected' }] }
		});

		const saveWithRejected = prompt => {
			writeFileSync(
				transcript,
				[
					JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }),
					rejected
				].join('\n')
			);

			return runIn(
				'.claude',
				'require-memory-request',
				{
					hook_event_name: 'PreToolUse',
					tool_name: 'Write',
					tool_input: { file_path: '/home/u/.claude/projects/p/memory/a.md' },
					transcript_path: transcript
				},
				tmp
			).status;
		};

		assert.equal(saveWithRejected('메모리 업데이트해'), 0);
		assert.equal(saveWithRejected('이것도 오탐임?'), 2);

		// 질문 창은 고른 답만 기록되므로 메모리를 묻는 질문의 수정 쪽 답은 요청으로 봄
		const saveWithAnswer = (question, value) => {
			const answer = JSON.stringify({
				type: 'user',
				toolUseResult: { answers: { [question]: value } },
				message: { role: 'user', content: [{ type: 'tool_result', content: value }] }
			});

			writeFileSync(
				transcript,
				[
					JSON.stringify({ type: 'user', message: { role: 'user', content: '이어서 작업해' } }),
					answer
				].join('\n')
			);

			return runIn(
				'.claude',
				'require-memory-request',
				{
					hook_event_name: 'PreToolUse',
					tool_name: 'Write',
					tool_input: { file_path: '/home/u/.claude/projects/p/memory/a.md' },
					transcript_path: transcript
				},
				tmp
			).status;
		};

		assert.equal(saveWithAnswer('메모리의 해시 항목을 고칠까요?', '업데이트'), 0);
		assert.equal(saveWithAnswer('메모리의 해시 항목을 고칠까요?', '그대로 두기'), 2);
		assert.equal(saveWithAnswer('메모리의 해시 항목을 고칠까요?', '저장하지 마'), 2);
		assert.equal(saveWithAnswer('청사진을 승인하시나요?', '업데이트'), 2);
	});
});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 가능 여부 훅이 검토형 질문을 표시하고 표시된 턴의 도구 결과에 안내를 붙인다`, () => {
		withTmp('portfolio-feasibility-post-', tmp => {
			const post = () =>
				runIn(tool, 'require-feasibility-verdict', { hook_event_name: 'PostToolUse' }, tmp).stdout;

			assert.equal(post(), '');
			runIn(
				tool,
				'require-feasibility-verdict',
				{
					hook_event_name: 'UserPromptSubmit',
					prompt: '훅 강제 가능성 검토 후 보고해'
				},
				tmp
			);

			const context = JSON.parse(post()).hookSpecificOutput.additionalContext;

			assert.ok(context.includes('가능합니다.'));
			assert.ok(context.includes('판정을 다시 쪼개지 말고'));
		});
	});

	// Claude는 같은 판정을 Stop의 block-unverified-claims.sh에서 하므로 이 훅이 Codex에만 있음
	test(`${tool} 미확인 추측 보고 훅이 추측과 미확인이 한 문장에 있으면 한 번 막는다`, {
		skip: tool !== '.codex'
	}, () => {
		withTmp('portfolio-unverified-', tmp => {
			const stop = (message, active = false) =>
				runIn(
					tool,
					'block-unverified-claims',
					{
						hook_event_name: 'Stop',
						last_assistant_message: message,
						stop_hook_active: active
					},
					tmp
				).stdout;

			const claim = '변경은 충돌 없이 적용될 것으로 보지만 아직 확인하지 않았습니다.';

			assert.equal(JSON.parse(stop(claim)).decision, 'block');
			assert.equal(stop(claim, true), '');
			assert.equal(stop('패치 적용 검사를 통과했습니다. 충돌은 없습니다.'), '');
			assert.equal(stop('권한이 없어 확인하지 못했습니다. 확인 방법은 아래와 같습니다.'), '');
			assert.equal(stop('"~것으로 보지만 미확인" 같은 보고를 막는 훅을 추가했습니다.'), '');

			for (const deferred of [
				'시험해 보기 전에는 확정할 수 없습니다.',
				'이번에 다시 시험하지는 않았습니다.',
				'새 훅을 실제로 만들어 돌려 본 결과는 아닙니다.',
				'`/cd` 후 동작은 미시험입니다.',
				'대기 시간은 측정하지 않았습니다.',
				'아직 시험하지 않았기 때문에 확정할 수 없습니다.',
				'이유는 아직 시험하지 않았습니다.'
			]) {
				assert.equal(JSON.parse(stop(deferred)).decision, 'block');
				assert.equal(stop(deferred, true), '');
			}

			assert.equal(stop('> 시험해 보기 전에는 확정할 수 없습니다.'), '');
			assert.equal(stop('문서에서 찾지 못해 근거는 없습니다.'), '');
			assert.equal(
				JSON.parse(stop('제가 삭제 범위를 결정했지만 배포 상태는 아직 확인하지 않았습니다.'))
					.decision,
				'block'
			);

			for (const exempt of [
				'확인하지 않은 이유는 주석 한 줄을 결론으로 받아들였기 때문입니다.',
				'그래서 피그마대로가 어떤 화면을 뜻하는지 확정할 수 없습니다.',
				'아니요, 처음에는 레퍼런스를 확인하지 않았습니다.'
			]) {
				assert.equal(stop(exempt), '');
			}

			assert.equal(JSON.parse(stop('레퍼런스는 확인하지 않았습니다.')).decision, 'block');
		});
	});
}

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 빈 예외 패턴이 확인 미룸 차단을 해제하지 않는다`, () => {
		withTmp('portfolio-empty-exempt-', tmp => {
			const hook = join(tmp, tool, 'hooks', 'block-unverified-claims.sh');
			const patterns = join(tmp, '.harness');
			const judge = join(tmp, 'judge.sh');

			mkdirSync(dirname(hook), { recursive: true });
			mkdirSync(patterns);
			writeFileSync(hook, readFileSync(resolve(H, tool, 'hooks', 'block-unverified-claims.sh')));
			writeFileSync(
				join(patterns, 'deferred-claims-pattern.txt'),
				readFileSync(resolve(H, '.harness/deferred-claims-pattern.txt'))
			);
			writeFileSync(join(patterns, 'deferred-claims-exempt-pattern.txt'), ' \n\t');
			writeFileSync(judge, '#!/bin/sh\ncat >/dev/null\necho \'{"ok": true}\'\n');
			chmodSync(judge, 0o755);

			const result = spawnSync('sh', [hook], {
				input: JSON.stringify({ last_assistant_message: '대기 시간은 측정하지 않았습니다.' }),
				encoding: 'utf8',
				cwd: tmp,
				env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judge }
			});

			assert.equal(result.status, 0, result.stderr);
			assert.equal(JSON.parse(result.stdout).decision, 'block');
		});
	});
}

// Claude 형식 transcript: 앞선 턴(도구 기록 A) → 이번 턴 사용자 질문 → 질문 창 직전 설명 텍스트 → 마지막 응답
const writeTranscript = tmp => {
	const path = join(tmp, 'transcript.jsonl');

	const entries = [
		{ type: 'user', uuid: 'u1', message: { content: '앞선 턴 지시' } },
		{
			type: 'assistant',
			message: {
				content: [{ type: 'tool_use', input: { command: 'git log -1 --format=%B OLDCOMMIT' } }]
			}
		},
		{
			type: 'user',
			message: { content: [{ type: 'tool_result', content: '앞선 턴 결과 PREVIOUS-EVIDENCE' }] }
		},
		{ type: 'user', uuid: 'u2', message: { content: '왜 남겨둔거임?' } },
		{
			type: 'assistant',
			message: { content: [{ type: 'text', text: '남겨 둔 이유는 EARLIER-REASON 입니다.' }] }
		},
		{ type: 'assistant', message: { content: [{ type: 'text', text: '보관했습니다.' }] } }
	];

	writeFileSync(path, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`);

	return path;
};

test('클로드 미확인 판정 훅이 이번 턴 앞선 텍스트와 직전 턴 도구 기록을 판정기에 넘긴다', () => {
	withTmp('portfolio-judge-', tmp => {
		const captured = join(tmp, 'prompt.txt');
		const judgeBin = join(tmp, 'judge.sh');

		writeFileSync(judgeBin, `#!/bin/sh\ncat >"${captured}"\necho '{"ok": true}'\n`);
		chmodSync(judgeBin, 0o755);

		const result = spawnSync('sh', [resolve(H, '.claude/hooks/block-unverified-claims.sh')], {
			input: JSON.stringify({
				session_id: 's1',
				transcript_path: writeTranscript(tmp),
				last_assistant_message: '보관했습니다.'
			}),
			encoding: 'utf8',
			cwd: H,
			env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judgeBin }
		});

		const prompt = readFileSync(captured, 'utf8');

		assert.equal(result.stdout, '');
		assert.ok(prompt.includes('EARLIER-REASON'));
		assert.ok(prompt.includes('PREVIOUS-EVIDENCE'));
		assert.ok(prompt.includes('반박 근거로 쓰지 않는다'));
		// 앞선 턴의 사용자 메시지는 원인 판정 대상에서 제외
		assert.ok(!prompt.split('[최근 도구 기록]')[0].includes('앞선 턴 지시'));
	});
});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 질문 응답 훅이 PreToolUse는 판정하지 않고 답하지 않은 질문이 있으면 턴 종료를 막는다`, () => {
		const judge = (tmp, name, body) => {
			const path = join(tmp, `${name}.sh`);

			writeFileSync(path, `#!/bin/sh\ncat >"${tmp}/called"\n${body}\n`);
			chmodSync(path, 0o755);

			return path;
		};

		const decide = (
			prompt,
			input,
			verdict,
			replies = ['기록하겠습니다.'],
			next = input,
			extra = []
		) =>
			withTmp('portfolio-answer-', tmp => {
				const transcript = join(tmp, 'transcript.jsonl');

				writeFileSync(
					transcript,
					`${[
						{ type: 'user', uuid: 'u1', message: { content: prompt } },
						...extra,
						...replies.map(text => ({
							type: 'assistant',
							message: { content: [{ type: 'text', text }] }
						}))
					]
						.map(entry => JSON.stringify(entry))
						.join('\n')}\n`
				);

				const bin = judge(tmp, 'judge', verdict);

				const call = (hookInput = input) =>
					spawnSync('sh', [resolve(H, tool, 'hooks', 'require-answer-before-edit.sh')], {
						input: JSON.stringify({ session_id: 's1', transcript_path: transcript, ...hookInput }),
						encoding: 'utf8',
						cwd: H,
						env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: bin }
					}).stdout;

				const first = call();
				const parsed = first.trim() ? JSON.parse(first) : null;

				return {
					result: parsed?.hookSpecificOutput?.permissionDecision ?? parsed?.decision ?? 'allow',
					again: call(next).trim() ? 'block' : 'allow',
					called: existsSync(join(tmp, 'called'))
				};
			});

		const edit = {
			hook_event_name: 'PreToolUse',
			tool_name: 'Edit',
			tool_input: { file_path: 'a.md' }
		};

		const bash = command => ({
			hook_event_name: 'PreToolUse',
			tool_name: 'Bash',
			tool_input: { command }
		});

		const ask = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: {} };
		const stop = { hook_event_name: 'Stop', last_assistant_message: '기록했습니다.' };
		const unanswered = `echo '{"unanswered": "뭐가 문제임?"}'`;
		const answered = `echo '{"unanswered": null}'`;
		const question = '28-8462로 하면 되는데 뭐가 문제임?';

		// PreToolUse 시점에는 같은 응답의 앞 텍스트가 transcript에 없어 판정하지 않음
		for (const input of [edit, ask, bash('echo 기록 > a.md'), bash("sed -i '' 's/a/b/' a.md")])
			assert.deepEqual(decide(question, input, unanswered), {
				result: 'allow',
				again: 'allow',
				called: false
			});

		// Stop은 같은 질문 묶음을 한 번만 막음
		assert.deepEqual(decide(question, stop, unanswered), {
			result: 'block',
			again: 'allow',
			called: true
		});
		// 답한 질문 묶음은 통과
		assert.deepEqual(decide(question, stop, answered), {
			result: 'allow',
			again: 'allow',
			called: true
		});
		// 의문형 후보가 없는 작업 지시는 판정기를 부르지 않음
		assert.deepEqual(decide('D16 답변 기록해', stop, unanswered), {
			result: 'allow',
			again: 'allow',
			called: false
		});
		// 응답 기록이 없으면 재조회한 뒤에도 미답변을 차단한다
		assert.equal(decide(question, { hook_event_name: 'Stop' }, unanswered, []).result, 'block');

		// 미답변 판정이 한 번만 나오면 재판정 결과(답함)를 따라 통과
		const flaky = `n=$(cat "$0.n" 2>/dev/null || echo 0); echo $((n + 1)) >"$0.n"; if [ "$n" = 0 ]; then ${unanswered}; else ${answered}; fi`;

		assert.equal(decide(question, stop, flaky).result, 'allow');
		// 판정기가 고장 나면 통과
		assert.equal(decide(question, stop, 'echo broken').result, 'allow');
		// 응답 기록이 없는 질문 턴은 막고, 질문 없는 작업 지시는 통과
		assert.equal(decide(question, stop, unanswered, []).result, 'block');
		assert.equal(decide('D16 답변 기록해', stop, unanswered, []).called, false);

		// 답변 요구 지시도 판정기에 넘김
		assert.equal(
			decide('확인하고 다시 답변해', stop, `echo '{"unanswered": "확인하고 다시 답변해"}'`).result,
			'block'
		);
		assert.equal(decide('설명해', stop, `echo '{"unanswered": "설명해"}'`).result, 'block');
		assert.equal(
			decide('승인해도 될까요?', stop, `echo '{"unanswered": "제가 한 질문인가요?"}'`).result,
			'allow'
		);
		assert.equal(
			decide('승인', stop, unanswered, undefined, undefined, [
				{
					type: 'attachment',
					attachment: {
						type: 'queued_command',
						prompt: '<hook_prompt>제가 한 질문인가요?</hook_prompt>'
					}
				}
			]).called,
			false
		);
		// 작업 뒤 결과 보고를 요구하는 지시는 판정기를 부르지 않음
		assert.equal(
			decide('메모리 업데이트하고 훅으로 강제할 수 있는지 검토 후 보고해', stop, unanswered).called,
			false
		);

		// 질문 창 직접 입력 질문은 이 훅이 판정하지 않음
		const freeText = {
			type: 'user',
			message: { content: [{ type: 'tool_result', content: '혼용함?' }] },
			toolUseResult: {
				questions: [
					{ question: '범위는?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }
				],
				answers: { '범위는?': '둘을 혼용하여 쓸거야?' }
			}
		};

		assert.deepEqual(decide('진행해', stop, unanswered, undefined, undefined, [freeText]), {
			result: 'allow',
			again: 'allow',
			called: false
		});
	});

	test(`${tool} 질문 응답 훅이 의문형 메시지만 판정기에 넘기고 작업 알림은 무시한다`, () => {
		const run = (entries, input) =>
			withTmp('portfolio-answer-scope-', tmp => {
				const transcript = join(tmp, 'transcript.jsonl');
				const captured = join(tmp, 'prompt.txt');
				const bin = join(tmp, 'judge.sh');

				writeFileSync(transcript, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`);
				writeFileSync(bin, `#!/bin/sh\ncat >"${captured}"\necho '{"unanswered": null}'\n`);
				chmodSync(bin, 0o755);
				spawnSync('sh', [resolve(H, tool, 'hooks', 'require-answer-before-edit.sh')], {
					input: JSON.stringify({ session_id: 's1', transcript_path: transcript, ...input }),
					encoding: 'utf8',
					cwd: H,
					env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: bin }
				});

				return existsSync(captured) ? readFileSync(captured, 'utf8') : null;
			});

		const stop = { hook_event_name: 'Stop', last_assistant_message: '답했습니다.' };

		const user = content => ({ type: 'user', uuid: 'u1', message: { content } });

		const queued = prompt => ({
			type: 'attachment',
			attachment: { type: 'queued_command', prompt }
		});

		const reply = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

		// 질문과 작업 지시가 섞이면 작업 지시는 판정기에 넘기지 않음
		const mixed = run([user('이건 왜 막힘?'), queued('메모리 업데이트해')], stop);

		assert.ok(mixed.includes('이건 왜 막힘?'));
		assert.ok(!mixed.includes('메모리 업데이트해'));
		// 작업 알림 안의 물음표는 질문 후보가 아님
		assert.equal(
			run([user('<task-notification>\n<summary>끝났나?</summary>\n</task-notification>')], stop),
			null
		);

		// 긴 턴에서도 앞부분 답이 판정기 입력에 남음
		const long = run([user('오탐임?'), reply('네. 오탐입니다.'), reply('가'.repeat(8000))], stop);

		assert.ok(long.includes('네. 오탐입니다.'));
	});
}

test('코덱스 원인 판정 훅이 이번 턴 앞선 텍스트를 판정기에 넘긴다', () => {
	withTmp('portfolio-codex-judge-', tmp => {
		const bin = join(tmp, 'bin');
		const captured = join(tmp, 'prompt.txt');

		mkdirSync(bin);
		mkdirSync(join(tmp, 'codex-why-judge'));
		writeFileSync(join(tmp, 'codex-why-judge', 't1'), '왜 남겨둔거임?');
		// codex exec -o <파일> - 형식: 입력은 표준입력, 판정은 -o 파일에 씀
		writeFileSync(
			join(bin, 'codex'),
			`#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\nout="$2"\ncat >"${captured}"\necho '{"ok": true}' >"$out"\n`
		);
		chmodSync(join(bin, 'codex'), 0o755);

		const result = spawnSync('sh', [resolve(H, '.codex/hooks/block-unverified-claims.sh')], {
			input: JSON.stringify({
				turn_id: 't1',
				transcript_path: writeTranscript(tmp),
				last_assistant_message: '보관했습니다.'
			}),
			encoding: 'utf8',
			cwd: H,
			env: { ...env, TMPDIR: tmp, PATH: `${bin}:${env.PATH}` }
		});

		assert.equal(result.stdout, '');
		assert.ok(readFileSync(captured, 'utf8').includes('EARLIER-REASON'));
		assert.match(readFileSync(captured, 'utf8'), /이유 질문이 여럿이면 질문별로/);
	});
});

test('클로드 기획서 인용 훅이 소문자 경로 인용과 코드 펜스·인용 줄은 통과시키고 근거 없는 주장 줄만 막는다', {
	skip: !existsSync(resolve(H, '.claude/hooks/check-prd-claim-citation.sh'))
}, () => {
	withTmp('portfolio-prd-', tmp => {
		const stop = text => {
			const path = join(tmp, 'transcript.jsonl');

			writeFileSync(
				path,
				`${[
					{ type: 'user', message: { content: '보고해' } },
					{ type: 'assistant', message: { content: [{ type: 'text', text }] } }
				]
					.map(entry => JSON.stringify(entry))
					.join('\n')}\n`
			);

			return spawnSync('sh', [resolve(H, '.claude/hooks/check-prd-claim-citation.sh')], {
				input: JSON.stringify({ session_id: 's1', transcript_path: path }),
				encoding: 'utf8',
				cwd: H,
				env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judgeBin }
			}).stdout;
		};

		const judgeBin = join(tmp, 'judge.sh');

		const judge = output => {
			writeFileSync(judgeBin, `#!/bin/sh\ncat >/dev/null\necho '${output}'\n`);
			chmodSync(judgeBin, 0o755);
		};

		judge('{"claims": [1]}');

		assert.equal(stop('집계 기준은 PRD 근거입니다(docs/prd.md:120).'), '');
		assert.equal(stop('```\n- PRD 사본 추가와 프로젝트 규칙에 PRD 경로 등록\n```'), '');
		assert.equal(stop('본문의 "PRD 사본 추가" 줄은 원래 커밋에 있던 줄입니다.'), '');
		assert.equal(stop('표기 규칙은 PRD 미정이라 사용자 결정 항목으로 분리합니다.'), '');
		assert.equal(JSON.parse(stop('집계 기준은 PRD에 따라 일 단위입니다.')).decision, 'block');

		judge('{"claims": []}');
		assert.equal(stop('PRD 기간·시간대 불일치는 사람 승인 필요 항목으로 분리합니다.'), '');

		judge('해석 불가');
		assert.equal(JSON.parse(stop('집계 기준은 PRD에 따라 일 단위입니다.')).decision, 'block');
	});
});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 확인 질문은 직접 판정을 먼저 요구하고 설명 요청과 인용은 통과시킨다`, () => {
		withTmp('harness-confirmation-', tmp => {
			const judge = join(tmp, 'judge.sh');
			const capture = join(tmp, 'prompt.txt');

			writeFileSync(judge, `#!/bin/sh\ncat >"${capture}"\necho '{"ask": true}'\n`);
			chmodSync(judge, 0o755);

			const hook = input =>
				spawnSync('sh', [resolve(H, tool, 'hooks/require-feasibility-verdict.sh')], {
					input: JSON.stringify({ session_id: 'confirmation', ...input }),
					encoding: 'utf8',
					env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judge }
				});

			const answer = text => {
				hook({ hook_event_name: 'UserPromptSubmit', prompt: '관련 파일까지 정리한거 맞지?' });

				return hook({ hook_event_name: 'Stop', last_assistant_message: text }).stdout;
			};

			for (const text of ['네. 정리했습니다.', '**아니요.** 남아 있습니다.', '확인할 수 없습니다.'])
				assert.equal(answer(text), '');

			assert.equal(JSON.parse(answer('아직 동기화 중입니다.')).decision, 'block');
			assert.ok(readFileSync(capture, 'utf8').includes('직접 확인 질문'));
			// 판정기가 잘못 true를 줘도 명확한 이유 질문은 이전 확인 표식을 지움.
			hook({ hook_event_name: 'UserPromptSubmit', prompt: '이 내용을 내가 지시한적 있음?' });
			assert.equal(
				hook({ hook_event_name: 'UserPromptSubmit', prompt: '근데 왜 todo에 추가함?' }).stdout,
				''
			);
			assert.equal(
				hook({
					hook_event_name: 'Stop',
					last_assistant_message: '로그 형식을 잘못 해석했기 때문입니다.'
				}).stdout,
				''
			);
			assert.equal(JSON.parse(answer('정리했습니다.')).decision, 'block');
			writeFileSync(judge, '#!/bin/sh\ncat >/dev/null\necho \'{"ask": false}\'\n');
			hook({ hook_event_name: 'UserPromptSubmit', prompt: '왜 그렇게 판단했어?' });
			assert.equal(
				hook({ hook_event_name: 'Stop', last_assistant_message: '당시 판단은 다음과 같습니다.' })
					.stdout,
				''
			);
		});
	});
}

test('코덱스 완료 주장 검사가 실제 JSONL의 최신 사용자 요청과 도구 근거를 전달한다', () => {
	withTmp('harness-completion-evidence-', tmp => {
		const bin = join(tmp, 'bin');
		const capture = join(tmp, 'prompt.txt');
		const transcript = join(tmp, 'transcript.jsonl');

		mkdirSync(bin);
		writeFileSync(
			join(bin, 'codex'),
			`#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\nout="$2"\ncat >"${capture}"\necho '{"ok": false, "reason": "남은 파일과 완료 주장이 다릅니다."}' >"$out"\n`
		);
		chmodSync(join(bin, 'codex'), 0o755);
		writeFileSync(
			transcript,
			[
				{
					type: 'response_item',
					payload: { role: 'user', content: [{ type: 'input_text', text: '이전 질문' }] }
				},
				{
					type: 'response_item',
					payload: { type: 'function_call_output', output: 'OLD-EVIDENCE' }
				},
				{
					type: 'response_item',
					payload: { role: 'user', content: [{ type: 'input_text', text: '임시 파일 남기지 마' }] }
				},
				{
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'update_plan',
						arguments: '{"plan":[{"status":"in_progress"}]}'
					}
				},
				{
					type: 'response_item',
					payload: {
						type: 'function_call_output',
						call_id: 'first',
						output: 'PermissionError: remaining.test.mjs'
					}
				},
				{
					type: 'response_item',
					payload: {
						type: 'function_call_output',
						call_id: 'retry',
						output: 'CURRENT-RESIDUE: remaining.test.mjs'
					}
				},
				{
					type: 'response_item',
					payload: {
						role: 'assistant',
						content: [{ type: 'output_text', text: 'EARLIER-EXPLANATION' }]
					}
				},
				{
					type: 'response_item',
					payload: {
						role: 'user',
						content: [
							{
								type: 'input_text',
								text: '<codex_internal_context>continue</codex_internal_context>'
							}
						]
					}
				}
			]
				.map(entry => JSON.stringify(entry))
				.join('\n{깨진 기록\n')
		);

		const result = spawnSync('sh', [resolve(H, '.codex/hooks/block-unverified-claims.sh')], {
			input: JSON.stringify({
				turn_id: 'completion',
				transcript_path: transcript,
				last_assistant_message: '모두 완료했습니다.'
			}),
			encoding: 'utf8',
			env: { ...env, TMPDIR: tmp, PATH: `${bin}:${env.PATH}` }
		});

		const prompt = readFileSync(capture, 'utf8');

		assert.equal(JSON.parse(result.stdout).decision, 'block');
		assert.ok(prompt.includes('임시 파일 남기지 마'));
		assert.ok(prompt.includes('update_plan:'));
		assert.ok(prompt.includes('in_progress'));
		assert.ok(
			prompt.indexOf('call_id=first: PermissionError') <
				prompt.indexOf('call_id=retry: CURRENT-RESIDUE')
		);
		assert.ok(prompt.includes('동일 대상의 후속 성공이나 읽기 확인'));
		assert.ok(prompt.includes('EARLIER-EXPLANATION'));
		assert.ok(!prompt.includes('OLD-EVIDENCE'));
		assert.ok(prompt.includes('허브 push나 PR 생성'));

		rmSync(capture);
		for (const routine of [
			'수정 사항을 반영했습니다.',
			'테스트가 통과했습니다.',
			'임시 파일을 정리했습니다.'
		]) {
			const skipped = spawnSync('sh', [resolve(H, '.codex/hooks/block-unverified-claims.sh')], {
				input: JSON.stringify({
					turn_id: 'routine',
					transcript_path: transcript,
					last_assistant_message: routine
				}),
				encoding: 'utf8',
				env: { ...env, TMPDIR: tmp, PATH: `${bin}:${env.PATH}` }
			});

			assert.equal(skipped.stdout, '');
			assert.ok(!existsSync(capture), routine);
		}
	});
});

test('하네스 편집 승인 판정은 문자열 도구 결과를 질문 창 답으로 보지 않고 오류 없이 넘긴다', () => {
	const script =
		'import sys; sys.path.insert(0, sys.argv[1]); from harness_edit_approval import message; print(message({"type": "user", "toolUseResult": "Error: rejected", "message": {"content": "ㄱㄱ"}}))';

	const run = spawnSync('python3', ['-c', script, resolve(H, '.harness')], {
		encoding: 'utf8',
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout.trim(), "('user', 'ㄱㄱ')");
});

test('하네스 편집 승인 판정은 작업 중 보낸 사용자 메시지(queued_command 첨부)를 사용자 답으로 읽는다', () => {
	const script =
		'import sys; sys.path.insert(0, sys.argv[1]); from harness_edit_approval import message; print(message({"type": "attachment", "attachment": {"type": "queued_command", "prompt": "ㄱㄱ", "origin": {"kind": "human"}}}))';

	const run = spawnSync('python3', ['-c', script, resolve(H, '.harness')], {
		encoding: 'utf8',
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout.trim(), "('user', 'ㄱㄱ')");
});

test('하네스 편집 승인 판정은 질문 창 답에 질문 문장을 함께 넘긴다', () => {
	const script =
		'import sys; sys.path.insert(0, sys.argv[1]); from harness_edit_approval import message; print(message({"type": "user", "toolUseResult": {"answers": {"청사진 승인?": "승인", "메모리 수정?": "업데이트"}}})[1])';

	const run = spawnSync('python3', ['-c', script, resolve(H, '.harness')], {
		encoding: 'utf8',
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout.trim(), '질문: 청사진 승인?\n답: 승인\n질문: 메모리 수정?\n답: 업데이트');
});

test('하네스 편집은 승인된 전체 경로·파일 상태·편집 내용이 일치할 때만 허용', () => {
	const project = mkdtempSync(join(marks, 'harness-lab-'));

	mkdirSync(join(project, '.harness'));
	writeFileSync(join(project, '.harness/paths'), '.claude/hooks/\n.codex/\n');
	writeFileSync(
		join(project, '.harness/harness_edit_approval.py'),
		readFileSync(join(H, '.harness/harness_edit_approval.py'))
	);
	writeFileSync(
		join(project, '.harness/judge_command.py'),
		readFileSync(join(H, '.harness/judge_command.py'))
	);
	writeFileSync(
		join(project, '.harness/bash_write_targets.py'),
		readFileSync(join(H, '.harness/bash_write_targets.py'))
	);

	const file = join(project, '.claude/hooks/new.sh');

	const data = {
		hook_event_name: 'PreToolUse',
		tool_name: 'Write',
		tool_input: { file_path: file, content: 'new' }
	};

	const hash = input =>
		createHash('sha256')
			.update(
				JSON.stringify({ input: input.tool_input, tool: input.tool_name }, (_key, value) =>
					value && typeof value === 'object' && !Array.isArray(value)
						? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
						: value
				)
			)
			.digest('hex');

	const plan = {
		id: 'test-plan',
		skill: 'harness-lab',
		root: project,
		changes: [{ before_sha256: { [file]: 'absent' }, edit_sha256: hash(data) }]
	};

	const message = (role, text, codex = false) =>
		codex
			? {
					type: 'response_item',
					payload: {
						role,
						content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }]
					}
				}
			: { type: role, message: { content: text } };

	const blueprint = (value = plan, codex = false) =>
		message('assistant', `<harness-plan>${JSON.stringify(value)}</harness-plan>`, codex);

	const judgeBin = join(project, 'bin');

	mkdirSync(judgeBin);

	const setStub = (name, content) => {
		writeFileSync(join(judgeBin, name), content);
		chmodSync(join(judgeBin, name), 0o755);
	};

	const judgeScript = mode => `#!/usr/bin/env python3
import json, sys
from pathlib import Path
if "${mode}" == "agy":
    request = json.loads(sys.argv[sys.argv.index("-p") + 1])
else:
    request = json.load(sys.stdin)
Path(${JSON.stringify(join(project, 'judge-request.json'))}).write_text(json.dumps(request, ensure_ascii=False))
text = request["user_reply"]
if text.startswith(("[Request interrupted", "<bash-")):
    sys.exit(1)
if text in ["승인", "ㅇㅇ 적용해", "ㅇㅇ 그렇게 해", "- test-plan 승인"]:
    decision = "approve"
elif text == "승인 취소":
    decision = "revoke"
elif text.endswith("?"):
    decision = "question"
else:
    decision = "unclear"
out = json.dumps({"decision": decision, "evidence": text}, ensure_ascii=False)
if "${mode}" == "codex":
    Path(sys.argv[sys.argv.index("-o") + 1]).write_text(out)
else:
    print(out)
`;

	setStub('claude', judgeScript('claude'));
	setStub('codex', '#!/bin/sh\nexit 1\n');
	setStub('agy', '#!/bin/sh\nexit 1\n');

	const call = (entries, input = data, { transcriptDir = project, runtime } = {}) => {
		mkdirSync(transcriptDir, { recursive: true });

		const transcript = join(transcriptDir, 'transcript.jsonl');

		writeFileSync(transcript, entries.map(value => JSON.stringify(value)).join('\n'));

		return spawnSync('sh', [join(H, '.claude/hooks/require-harness-lab-before-harness-edit.sh')], {
			input: JSON.stringify({ ...input, cwd: input.cwd ?? project, transcript_path: transcript }),
			encoding: 'utf8',
			env: {
				...env,
				CLAUDE_PROJECT_DIR: project,
				PATH: `${judgeBin}:${env.PATH}`,
				...(runtime && { HARNESS_RUNTIME: runtime })
			}
		});
	};

	const approved = [blueprint(), message('user', '승인')];

	assert.equal(call(approved).status, 0);

	// 실제 명령의 저장소 루트 cd 접두어만 제거해 승인 해시와 비교
	const bashInput = command => ({
		hook_event_name: 'PreToolUse',
		tool_name: 'Bash',
		tool_input: { command }
	});

	const rootPrefixPlan = {
		...plan,
		changes: [
			{
				before_sha256: { [file]: 'absent' },
				edit_sha256: hash(bashInput('touch .claude/hooks/new.sh'))
			}
		]
	};

	assert.equal(
		call(
			[blueprint(rootPrefixPlan), message('user', '승인')],
			bashInput(`cd "${project}" && touch .claude/hooks/new.sh`)
		).status,
		0
	);
	assert.equal(
		call(
			[blueprint(rootPrefixPlan), message('user', '승인')],
			bashInput('cd /tmp && touch .claude/hooks/new.sh')
		).status,
		0
	);

	// 한 응답의 여러 계획 중 현재 저장소 계획을 선택하고 승인·파일 해시는 계속 확인
	const otherPlan = { ...plan, root: join(project, 'other') };

	const combined = (first, second) =>
		message(
			'assistant',
			`<harness-plan>${JSON.stringify(first)}</harness-plan><harness-plan>${JSON.stringify(second)}</harness-plan>`
		);

	assert.equal(call([combined(otherPlan, plan), message('user', '승인')]).status, 0);
	assert.equal(call([combined(plan, otherPlan), message('user', '승인')]).status, 0);
	assert.equal(call([combined(otherPlan, plan)]).status, 2);
	assert.equal(
		call([combined(otherPlan, plan), message('user', '승인')], {
			...data,
			tool_input: { ...data.tool_input, content: 'different' }
		}).status,
		2
	);
	assert.equal(call([blueprint(), message('user', '승인'), blueprint(otherPlan)]).status, 2);
	// 계획과 승인 사이의 중단 표시·직접 실행 명령 기록은 판정기로 보내지 않아 판정기 실패가 승인을 끊지 않음
	assert.equal(
		call([
			blueprint(),
			message('user', '[Request interrupted by user for tool use]'),
			message('user', '<bash-input>ls</bash-input>'),
			message('user', '승인')
		]).status,
		0
	);

	// 계획 파일 참조는 파일 해시가 맞을 때만 계획으로 인정
	const planFile = join(project, 'plan.json');

	writeFileSync(planFile, JSON.stringify(plan));

	const planRef = digest =>
		message('assistant', `<harness-plan-file path="${planFile}" sha256="${digest}"/>`);

	assert.equal(
		call([
			planRef(createHash('sha256').update(readFileSync(planFile)).digest('hex')),
			message('user', '승인')
		]).status,
		0
	);
	assert.equal(call([planRef('0'.repeat(64)), message('user', '승인')]).status, 2);
	assert.equal(call([blueprint(), message('user', 'ㅇㅇ 그렇게 해')]).status, 0);
	assert.equal(call([blueprint(), message('user', '- test-plan 승인')]).status, 0);
	assert.equal(call([blueprint(), message('user', '승인해도 돼?')]).status, 2);
	assert.equal(call([blueprint(plan, true), message('user', 'ㅇㅇ 적용해', true)]).status, 0);
	assert.equal(
		call([
			blueprint(),
			message(
				'user',
				'<send_user_message_question_reply>[{"answer":"승인","question":"이 수정안을 승인할까요?"}]</send_user_message_question_reply>'
			)
		]).status,
		0
	);

	const requestWithQuestion = JSON.parse(readFileSync(join(project, 'judge-request.json'), 'utf8'));

	assert.equal(requestWithQuestion.user_reply, '승인');
	assert.deepEqual(requestWithQuestion.question_context, ['이 수정안을 승인할까요?']);
	assert.equal(
		call([
			blueprint(),
			message(
				'user',
				'<send_user_message_question_reply>[{"answer":"승인 취소","question":"승인합니다"}]</send_user_message_question_reply>'
			)
		]).status,
		2
	);
	assert.equal(call([blueprint()]).status, 2);
	assert.equal(
		call([
			{
				type: 'assistant',
				message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'harness-lab' } }] }
			},
			message('user', '승인')
		]).status,
		2
	);
	assert.equal(
		call(approved, { ...data, tool_input: { ...data.tool_input, content: 'different' } }).status,
		2
	);
	assert.equal(
		call(approved, {
			...data,
			tool_input: { ...data.tool_input, file_path: join(project, '.codex/new.sh') }
		}).status,
		2
	);
	assert.equal(call([blueprint(), message('user', '<hook_prompt>승인</hook_prompt>')]).status, 2);
	assert.equal(call([...approved, message('user', '승인 취소')]).status, 2);
	// 승인 뒤 도구 결과(본문 없는 user 항목)가 이어져도 승인 유지
	assert.equal(
		call([
			...approved,
			{ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }
		]).status,
		0
	);
	assert.equal(call([...approved, blueprint()]).status, 0);

	// Claude Code가 지운 `cd <작업 폴더> && ` 접두는 계획 해시와 대조할 때 다시 붙여 봄
	const bash = {
		...data,
		tool_name: 'Bash',
		tool_input: { command: 'cp new.sh .claude/hooks/new.sh', description: '복사' }
	};

	const prefixed = {
		...bash,
		tool_input: { ...bash.tool_input, command: `cd ${project} && ${bash.tool_input.command}` }
	};

	const bashPlan = (input, digest = hash(input)) => ({
		...plan,
		changes: [{ before_sha256: { [file]: 'absent' }, edit_sha256: digest }]
	});

	assert.equal(call([blueprint(bashPlan(prefixed)), message('user', '승인')], bash).status, 0);
	assert.equal(call([blueprint(bashPlan(bash)), message('user', '승인')], bash).status, 0);
	assert.equal(
		call([blueprint(bashPlan(prefixed)), message('user', '승인')], {
			...bash,
			tool_input: { ...bash.tool_input, command: 'cp other.sh .claude/hooks/new.sh' }
		}).status,
		2
	);

	// Claude Code가 채운 Edit의 replace_all 기본값 false는 빼고도 계획 해시와 대조함
	const edit = {
		...data,
		tool_name: 'Edit',
		tool_input: { file_path: file, old_string: 'a', new_string: 'b' }
	};

	assert.equal(
		call([blueprint(bashPlan(edit)), message('user', '승인')], {
			...edit,
			tool_input: { ...edit.tool_input, replace_all: false }
		}).status,
		0
	);
	assert.equal(
		call([blueprint(bashPlan(edit)), message('user', '승인')], {
			...edit,
			tool_input: { ...edit.tool_input, replace_all: true }
		}).status,
		2
	);

	// 차단 메시지에 훅이 계산한 편집 해시와 대상 파일 해시를 표시해 청사진과 바로 대조하게 함
	const blocked = call([], edit);

	assert.ok(blocked.stderr.includes(`edit_sha256=${hash(edit)}`));
	assert.ok(blocked.stderr.includes('"absent"'));
	assert.equal(call([message('user', `${file} 수정해`)]).status, 2);

	// 인터프리터가 실행하는 하네스 스크립트 경로는 쓰기 대상이 아님, 같은 명령의 쓰기 대상이 하네스면 차단
	const run = command => call([], { ...bash, tool_input: { command, description: '실행' } }).status;

	assert.equal(run('grep -n "git mv" .claude/hooks/new.sh'), 0);
	assert.equal(run('grep -n "git -C /tmp rm" .claude/hooks/new.sh'), 0);
	assert.equal(run('printf "cd /tmp; x"'), 0);
	assert.equal(run('git diff > out.patch && grep -n "git rm" .claude/hooks/new.sh'), 0);
	assert.equal(run('sh -c "git checkout .claude/hooks/new.sh"'), 2);
	assert.equal(run(`python3 -c 'import os; open(os.environ["TARGET"],"w").write("x")'`), 2);
	assert.equal(run(`python3 -c 'print(1)'`), 0);
	assert.equal(run('git mv .claude/hooks/a.sh .claude/hooks/new.sh'), 2);
	assert.equal(run('echo ok && git rm .claude/hooks/new.sh'), 2);

	assert.equal(run('node .codex/run.mjs check --write src/a.ts > out.log'), 0);
	assert.equal(run('sh .claude/hooks/new.sh > out.log'), 0);
	assert.equal(run('node .codex/run.mjs > .claude/hooks/new.sh'), 2);
	assert.equal(run('cp new.sh .claude/hooks/new.sh'), 2);

	const workdirCall = (command, workdir) =>
		call([], { ...bash, tool_input: { command, workdir } }).status;

	assert.equal(workdirCall('cp new.sh .claude/hooks/new.sh', join(project, 'other')), 0);
	assert.equal(
		call([], {
			...bash,
			cwd: join(project, 'other'),
			tool_input: { command: 'cp new.sh .claude/hooks/new.sh' }
		}).status,
		0
	);
	assert.equal(
		call([], { ...bash, cwd: project, tool_input: { command: 'cp new.sh .claude/hooks/new.sh' } })
			.status,
		2
	);
	assert.equal(workdirCall('cp new.sh .claude/hooks/new.sh', project), 2);

	const pythonWrite = `python3 -c 'from pathlib import Path; Path(".claude/hooks/new.sh").write_text("x")'`;

	assert.equal(workdirCall(pythonWrite, join(project, 'other')), 0);
	assert.equal(workdirCall(pythonWrite, project), 2);
	assert.equal(
		workdirCall(`cd ${project} && touch .claude/hooks/new.sh`, join(project, 'other')),
		2
	);
	assert.equal(workdirCall('cd .. && touch .claude/hooks/new.sh', join(project, 'other')), 2);
	assert.equal(
		workdirCall(`cd ${project} && cp new.sh .claude/hooks/new.sh`, join(project, 'other')),
		2
	);
	assert.equal(run(`cd "${join(project, 'other')}" && cp new.sh .claude/hooks/new.sh`), 0);
	assert.equal(run(`cd "${project}" && cp new.sh .claude/hooks/new.sh`), 2);
	assert.equal(
		run(`cd "${join(project, 'other')}" && cd "${project}" && cp new.sh .claude/hooks/new.sh`),
		2
	);
	assert.equal(
		run(`cd "${join(project, 'other')}" && git -C "${project}" rm .claude/hooks/new.sh`),
		2
	);
	assert.equal(run(`git -C "${project}" status --short`), 0);
	assert.equal(run('cp new.sh .claude/hooks/new.sh'), 2);
	// 따옴표 안 >는 리다이렉트가 아님, -c 뒤 셸 코드와 따옴표로 감싼 대상의 리다이렉트는 판정
	assert.equal(run('grep -n ">>" .claude/hooks/new.sh'), 0);
	assert.equal(run('echo x > ".claude/hooks/new.sh"'), 2);
	assert.equal(run('sh -c "echo x > .claude/hooks/new.sh"'), 2);
	// 쓰기 대상은 리다이렉트 대상과 쓰기 명령 구간의 인자로 한정, 파이프 없이 파일로 쓰는 cat heredoc 본문은 데이터
	assert.equal(run('git diff > out.patch && grep -n x .claude/hooks/new.sh'), 0);
	assert.equal(run('S=tmp; git diff > $S/a.patch; grep -n x .claude/hooks/new.sh'), 0);
	assert.equal(run('rm -f out.log; cat .claude/hooks/new.sh'), 0);
	assert.equal(run("cat > notes.py <<'EOF'\nopen('.claude/hooks/new.sh', 'w')\nEOF"), 0);
	assert.equal(run("cat > .claude/hooks/new.sh <<'EOF'\nx\nEOF"), 2);
	assert.equal(run('S=.claude/hooks; cp new.sh $S/new.sh'), 2);
	assert.equal(run("cat <<'EOF' | sh\necho x > .claude/hooks/new.sh\nEOF"), 2);
	assert.equal(run("python3 - <<'EOF'\nopen('.claude/hooks/new.sh', 'w')\nEOF"), 2);
	// $(cat <<EOF ... EOF) 치환 본문은 문자열 데이터, 치환 결과를 하네스로 리다이렉트하면 판정
	assert.equal(
		run(
			'git add .claude/hooks/new.sh && git commit -m "$(cat <<\'EOF\'\nfix: git rm 정리\nEOF\n)"'
		),
		0
	);
	assert.equal(run('echo "$(cat <<\'EOF\'\nx\nEOF\n)" > .claude/hooks/new.sh'), 2);

	// python 코드(-c, heredoc)는 구문 분석으로 구한 쓰기 대상만 판정, 풀 수 없는 쓰기는 명령의 모든 경로를 대상으로 봄
	const py = code => run(`python3 - <<'EOF'\n${code}\nEOF`);

	assert.equal(
		py("s = open('.claude/hooks/new.sh').read()\nopen('out.txt', 'w').write(s.replace('a', 'b'))"),
		0
	);
	assert.equal(
		run(
			"S=tmp; python3 - \"$S\" <<'EOF'\nimport sys\np = sys.argv[1] + '/a.py'\nopen(p, 'w').write(open('.claude/hooks/new.sh').read())\nEOF"
		),
		0
	);
	assert.equal(
		run(`python3 -c 'open("out.txt", "w").write(open(".claude/hooks/new.sh").read())'`),
		0
	);
	assert.equal(py("from pathlib import Path\nPath('.claude/hooks/new.sh').write_text('x')"), 2);
	assert.equal(py("import shutil\nshutil.copy('a', '.claude/hooks/new.sh')"), 2);
	assert.equal(py("import os\nos.remove('.claude/hooks/new.sh')"), 2);
	assert.equal(py("for p in ['.claude/hooks/new.sh']:\n    open(p, 'w')"), 2);
	assert.equal(py("import subprocess\nsubprocess.run(['cp', 'a', '.claude/hooks/new.sh'])"), 2);
	assert.equal(run("cd .claude/hooks && python3 - <<'EOF'\nopen('new.sh', 'w')\nEOF"), 2);
	// 대입은 문장 순서대로, 함수는 호출 인자로, subprocess·$(...)·상수 목록 for는 실행할 명령으로 판정, eval은 판정할 수 없음
	assert.equal(
		py("p = '.claude/hooks/new.sh'\ns = open(p).read()\np = 'out.txt'\nopen(p, 'w').write(s)"),
		0
	);
	assert.equal(py("p = 'out.txt'\nopen(p, 'w')\np = '.claude/hooks/new.sh'\nopen(p, 'w')"), 2);
	assert.equal(
		py("def rep(p):\n    open(p, 'w')\nrep('out.txt')\nprint(open('.claude/hooks/new.sh').read())"),
		0
	);
	assert.equal(py("def rep(p):\n    open(p, 'w')\nrep('.claude/hooks/new.sh')"), 2);
	assert.equal(py("import subprocess\nsubprocess.run(['sh', '.claude/hooks/new.sh'])"), 0);
	assert.equal(
		py(
			"import os, subprocess\nhook = os.path.join(os.getcwd(), 'x.sh')\nsubprocess.run(['sh', hook])\nprint(open('.claude/hooks/new.sh').read())"
		),
		0
	);
	assert.equal(
		py(
			"for t in ('a', 'b'):\n    open(t + '.txt', 'w')\nprint(open('.claude/hooks/new.sh').read())"
		),
		0
	);
	assert.equal(py("for t in ('new',):\n    open('.claude/hooks/' + t + '.sh', 'w')"), 2);
	assert.equal(run('for t in a b; do cp .claude/hooks/new.sh out-$t.sh; done'), 0);
	assert.equal(run('for t in new; do cp a .claude/hooks/$t.sh; done'), 2);
	assert.equal(run('B=$(git hash-object .claude/hooks/new.sh) && echo $B > out.txt'), 0);
	assert.equal(run('cp a $(echo .claude/hooks/new.sh)'), 2);
	assert.equal(run('grep x .claude/hooks/new.sh 2>/tmp/e.$$; rm -f /tmp/e.$$'), 0);
	assert.equal(py("eval('1')\nprint(open('.claude/hooks/new.sh').read())"), 2);

	const patch = {
		...data,
		tool_name: 'apply_patch',
		tool_input: { command: '*** Begin Patch\n*** Add File: .codex/new.sh\n+new\n*** End Patch' }
	};

	const patchPlan = {
		...plan,
		changes: [
			{ before_sha256: { [join(project, '.codex/new.sh')]: 'absent' }, edit_sha256: hash(patch) }
		]
	};

	assert.equal(call([blueprint(patchPlan, true), message('user', '승인', true)], patch).status, 0);
	assert.equal(call([], patch).status, 2);

	// git restore --staged는 인덱스만 바꾸므로 하네스 경로가 함께 있어도 판정하지 않고, 작업 트리 복원은 차단
	const bashCommand = command => ({ ...data, tool_name: 'Bash', tool_input: { command } });

	assert.equal(call([], bashCommand(`git restore --staged a.txt && git add -- ${file}`)).status, 0);
	assert.equal(call([], bashCommand(`git restore --staged --worktree ${file}`)).status, 2);
	assert.equal(call([], bashCommand(`git restore ${file}`)).status, 2);
	// grep 검색어 안의 쓰기 명령 문자열은 판정하지 않고, 리다이렉트와 sh -c 안의 쓰기 명령은 차단
	assert.equal(call([], bashCommand(`grep -n "git restore" ${file}`)).status, 0);
	assert.equal(call([], bashCommand(`grep -n "x" a.txt > ${file}`)).status, 2);
	assert.equal(call([], bashCommand(`sh -c "git checkout ${file}"`)).status, 2);

	// 과거 청사진 뒤 사용자 메시지는 판정기를 호출하지 않고 최종 청사진 이후만 판정
	const oldPlan = { ...plan, id: 'old-plan' };
	const callLog = join(project, 'judge-calls.log');

	setStub(
		'claude',
		`#!/usr/bin/env python3
import json, sys
from pathlib import Path
with Path(${JSON.stringify(callLog)}).open("a", encoding="utf-8") as log:
    log.write("call\\n")
request = json.load(sys.stdin)
text = request["user_reply"]
decision = "approve" if text == "승인" else "unclear"
print(json.dumps({"decision": decision, "evidence": text}, ensure_ascii=False))
`
	);
	assert.equal(
		call([
			blueprint(oldPlan),
			message('user', '이전 질문 1'),
			message('user', '이전 질문 2'),
			blueprint(),
			message('user', '승인')
		]).status,
		0
	);
	assert.equal(readFileSync(callLog, 'utf8').trim().split('\n').length, 1);

	// 판정기 응답 해석 실패는 1회 재호출로 판정
	const flaky = join(project, 'judge-flaky.log');

	setStub(
		'claude',
		`#!/usr/bin/env python3
import json, sys
from pathlib import Path
log = Path(${JSON.stringify(flaky)})
first = not log.exists()
log.write_text("called")
text = json.load(sys.stdin)["user_reply"]
print("not json" if first else json.dumps({"decision": "approve", "evidence": text}, ensure_ascii=False))
`
	);
	assert.equal(call(approved).status, 0);
	// 판정기는 런타임별 하나만 쓰고 실패해도 다른 판정기로 넘어가지 않음
	setStub('claude', '#!/bin/sh\nexit 1\n');
	setStub('codex', judgeScript('codex'));
	setStub('agy', judgeScript('agy'));
	assert.equal(call(approved).status, 2);

	// Codex 세션 transcript(~/.codex/sessions)면 .claude 사본에서도 codex 판정기
	const codexSessions = join(project, '.codex/sessions/2026');

	assert.equal(call(approved, data, { transcriptDir: codexSessions }).status, 0);
	assert.equal(
		call([...approved, message('user', '승인 취소')], data, { transcriptDir: codexSessions })
			.status,
		2
	);
	// Antigravity 어댑터가 넘긴 HARNESS_RUNTIME이면 agy 판정기
	assert.equal(call(approved, data, { runtime: 'antigravity' }).status, 0);
	setStub('agy', '#!/bin/sh\nexit 1\n');
	assert.equal(call(approved, data, { runtime: 'antigravity' }).status, 2);
	// 이후 테스트를 위해 claude 복구
	setStub('claude', judgeScript('claude'));
	mkdirSync(join(project, '.claude/hooks'), { recursive: true });
	writeFileSync(file, 'changed');
	assert.equal(call(approved).status, 2);
	assert.equal(
		call([], { ...data, tool_input: { file_path: join(project, 'src/app.ts') } }).status,
		0
	);
});

for (const tool of ['.claude', '.codex'])
	test(`${tool} 질문 창의 질문 본문을 제외하고 선택 답만 판정`, () => {
		const prompt = `<send_user_message_question_reply>${JSON.stringify([{ answer: '위 diff 적용', question: '청사진을 검토하고 적용할까요?' }])}</send_user_message_question_reply>`;

		const extract = prompt =>
			spawnSync('sh', [join(H, tool, 'hooks/user-prompt-text.sh')], {
				input: JSON.stringify({ prompt }),
				encoding: 'utf8'
			});

		assert.equal(extract(prompt).stdout.trim(), '위 diff 적용');

		const embedded = `<send_user_message_question_reply>${JSON.stringify([{ answer: '태그 </send_user_message_question_reply> 뒤도 보존' }])}</send_user_message_question_reply>`;

		assert.equal(
			extract(embedded).stdout.trim(),
			'태그 </send_user_message_question_reply> 뒤도 보존'
		);

		const session_id = `question-answer-${tool}`;

		const submit = value =>
			run(tool, 'confirm-edit-on-report-request', {
				hook_event_name: 'UserPromptSubmit',
				session_id,
				prompt: value
			});

		const edit = () =>
			run(tool, 'confirm-edit-on-report-request', {
				hook_event_name: 'PreToolUse',
				session_id,
				tool_input: { file_path: 'src/example.ts' }
			});

		submit(prompt);
		assert.equal(edit().stdout.trim(), '');
		submit('판단 후 보고만 해');
		assert.equal(JSON.parse(edit().stdout).hookSpecificOutput.permissionDecision, 'ask');
		submit(
			'<send_user_message_question_reply>[{"answer":"수정해", "question":"보고만 할까요?"}]</send_user_message_question_reply>'
		);
		assert.equal(edit().stdout.trim(), '');
		submit('판단 후 보고만 해');
		submit(
			'<send_user_message_question_reply>[{"answer":"해시 청사진대로 적용 후 커밋·푸시", "question":"수정을 승인할까요?"}]</send_user_message_question_reply>'
		);
		assert.equal(edit().stdout.trim(), '');
		if (tool === '.codex') {
			submit('“청사진대로 적용 (권장)” 문구를 검토하고 보고만 해');
			assert.equal(JSON.parse(edit().stdout).hookSpecificOutput.permissionDecision, 'ask');
			submit(
				'<send_user_message_question_reply>[{"answer":"청사진대로 적용 (권장)","question":"청사진을 검토하고 적용할까요?"}]</send_user_message_question_reply>'
			);
			assert.equal(edit().stdout.trim(), '');
		}

		const invalid = extract(
			'<send_user_message_question_reply>invalid</send_user_message_question_reply>'
		);

		assert.equal(invalid.status, 0, invalid.stderr);
		assert.equal(invalid.stdout.trim(), '');
	});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 물음표 없는 후속 질문과 판정기 오류를 구분한다`, () => {
		withTmp('answer-before-edit-regression-', tmp => {
			const transcript = join(tmp, 'turn.jsonl');
			const judge = join(tmp, 'judge.sh');
			const original = { type: 'user', uuid: 'u1', message: { content: '왜 이렇게 처리했어?' } };

			const writeTranscript = (...entries) =>
				writeFileSync(
					transcript,
					[original, ...entries].map(entry => JSON.stringify(entry)).join('\n')
				);

			const verdict = value => {
				writeFileSync(judge, `#!/bin/sh\ncat >/dev/null\n${value}\n`);
				chmodSync(judge, 0o755);
			};

			const check = (event = 'Stop') => {
				const result = spawnSync('sh', [join(H, tool, 'hooks/require-answer-before-edit.sh')], {
					input: JSON.stringify({
						hook_event_name: event,
						tool_name: 'Bash',
						tool_input: { command: 'echo 기록>a.md' },
						session_id: 'same',
						transcript_path: transcript
					}),
					encoding: 'utf8',
					env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judge }
				});

				assert.equal(result.status, 0, result.stderr);

				return result.stdout;
			};

			writeTranscript();
			verdict('exit 1');
			assert.equal(check(), '');
			verdict(`echo '{"unanswered": null}'`);
			assert.equal(check(), '');
			writeTranscript({
				type: 'attachment',
				attachment: { type: 'queued_command', prompt: '이게 맞는 건가' }
			});
			verdict('exit 1');
			assert.equal(check(), '');
			verdict(`echo '{"unanswered":"이게 맞는 건가"}'`);
			assert.equal(check('PreToolUse'), '');
			assert.equal(JSON.parse(check()).decision, 'block');
		});
	});
}

for (const tool of ['.claude', '.codex']) {
	test(`${tool} 구현자 테스트 훅이 새 테스트 파일과 케이스 추가만 차단한다`, () => {
		withTmp('harness-implementer-tests-', tmp => {
			mkdirSync(join(tmp, 'tests', 'e2e'), { recursive: true });
			writeFileSync(join(tmp, 'tests', 'e2e', 'a.spec.ts'), "test('a', () => {});\n");

			const check = (agent_type, tool_name, tool_input) =>
				run(
					tool,
					'block-implementer-new-tests',
					{ agent_type, tool_name, cwd: tmp, tool_input },
					tmp
				).status;

			const fresh = { file_path: 'tests/perf/new.spec.ts', content: 'x' };

			assert.equal(check('backend-developer', 'Write', fresh), 2);
			assert.equal(
				check('bug-fixer', 'Write', { file_path: 'src/x.test.ts', content: "it('a')" }),
				2
			);
			assert.equal(check('qa-engineer', 'Write', fresh), 0);
			assert.equal(check(undefined, 'Write', fresh), 0);
			assert.equal(
				check('frontend-developer', 'Write', { file_path: 'src/a.ts', content: 'x' }),
				0
			);
			assert.equal(
				check('frontend-developer', 'Edit', {
					file_path: 'tests/e2e/a.spec.ts',
					old_string: "test('a', f);",
					new_string: "test('a', f);\ntest.each([1])('b', f);"
				}),
				2
			);
			assert.equal(
				check('frontend-developer', 'Edit', {
					file_path: 'tests/e2e/a.spec.ts',
					old_string: 'for (const w of [1440, 390]) test("x " + w, f);',
					new_string: 'for (const w of [1440]) test("x " + w, f);'
				}),
				0
			);
			assert.equal(
				check('frontend-developer', 'Edit', {
					file_path: 'tests/e2e/a.spec.ts',
					old_string: "test('a', f);",
					new_string: ''
				}),
				0
			);
			assert.equal(
				check('frontend-developer', 'Write', {
					file_path: 'tests/e2e/a.spec.ts',
					content: "test('a', f);\ntest.describe('g', f);"
				}),
				0
			);
		});
	});
}

for (const tool of ['.claude', '.codex']) {
	test(`${tool} best practice 판단을 맡긴 턴은 문서 조회 전에 파일 수정을 막는다`, () => {
		withTmp('source-before-best-practice-', tmp => {
			const transcript = join(tmp, 'turn.jsonl');

			const write = (...entries) =>
				writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

			const check = (tool_name = 'Edit', tool_input = { file_path: 'a.ts' }) => {
				const result = runIn(
					tool,
					'require-source-before-best-practice-edit',
					{ hook_event_name: 'PreToolUse', tool_name, tool_input, transcript_path: transcript },
					tmp
				);

				assert.equal(result.status, 0, result.stderr);

				return result.stdout;
			};

			const delegate = {
				type: 'user',
				message: { content: '키보드 처리는 best practice 판단하여 처리해' }
			};

			const lookup = name => ({
				type: 'assistant',
				message: { content: [{ type: 'tool_use', name, input: {} }] }
			});

			write(delegate);
			assert.match(check(), /문서 조회가 없습니다/);
			assert.equal(check('Bash', { command: 'git status --short' }), '');
			assert.match(check('Bash', { command: 'echo x > a.md' }), /deny/);
			write(delegate, lookup('Read'));
			assert.match(check(), /deny/);
			write(delegate, lookup('WebSearch'));
			assert.equal(check(), '');
			write(delegate, lookup('mcp__context7__query-docs'));
			assert.equal(check(), '');
			write(delegate, {
				type: 'assistant',
				message: {
					content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'web-fetch' } }]
				}
			});
			assert.equal(check(), '');
			write(lookup('WebSearch'), delegate);
			assert.match(check(), /deny/);
			write(delegate, lookup('WebSearch'), {
				type: 'user',
				message: { content: '이제 이 파일 고쳐' }
			});
			assert.equal(check(), '');
			write({ type: 'user', message: { content: 'best practice가 뭔데?' } });
			assert.equal(check(), '');
			write(
				{ type: 'user', message: { content: '이거 고쳐' } },
				{
					type: 'attachment',
					attachment: { type: 'queued_command', prompt: 'best practice로 알아서 적용해' }
				}
			);
			assert.match(check(), /deny/);
			write({
				type: 'user',
				message: { content: '<pasted_content>best practice 판단</pasted_content> 이거 요약해' }
			});
			assert.equal(check(), '');
			write(
				{
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'user',
						content: [{ type: 'input_text', text: 'best practice 판단해서 처리해' }]
					}
				},
				{ type: 'response_item', payload: { type: 'web_search_call' } }
			);
			assert.equal(check(), '');
			write({
				type: 'response_item',
				payload: {
					type: 'message',
					role: 'user',
					content: [{ type: 'input_text', text: 'best practice 판단해서 처리해' }]
				}
			});
			assert.match(check(), /deny/);

			const shellResult =
				'<user_shell_command><command>sh example.sh</command><result>best practice 판단 적용</result></user_shell_command>';

			const codexUser = text => ({
				type: 'response_item',
				payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
			});

			write(codexUser(shellResult));
			assert.equal(check(), '');
			write(codexUser(`${shellResult}\nbest practice 판단해서 적용해`));
			assert.match(check(), /deny/);
			writeFileSync(transcript, 'not json');
			assert.equal(check(), '');
		});
	});
}

for (const tool of ['.claude', '.codex']) {
	test(`${tool} best practice 질문은 원문을 열고 링크를 적기 전에 턴 종료를 막는다`, () => {
		withTmp('best-practice-stop-', tmp => {
			const transcript = join(tmp, 'turn.jsonl');
			const judge = join(tmp, 'judge.sh');
			const called = join(tmp, 'called');

			const setJudge = output => {
				rmSync(called, { force: true });
				writeFileSync(judge, `#!/bin/sh\ncat >"${called}"\necho '${output}'\n`);
				chmodSync(judge, 0o755);
			};

			const stop = (entries, last, extra = {}) => {
				writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

				const result = spawnSync(
					'sh',
					[resolve(H, tool, 'hooks/require-source-before-best-practice-edit.sh')],
					{
						input: JSON.stringify({
							hook_event_name: 'Stop',
							transcript_path: transcript,
							last_assistant_message: last,
							...extra
						}),
						encoding: 'utf8',
						cwd: H,
						env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judge }
					}
				);

				assert.equal(result.status, 0, result.stderr);
				assert.equal(result.stderr, '');

				return result.stdout;
			};

			const user = content => ({ type: 'user', message: { content } });
			const reply = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

			const queued = prompt => ({
				type: 'attachment',
				attachment: { type: 'queued_command', prompt }
			});

			const use = (name, input, content = '본문', is_error = false) => [
				{ type: 'assistant', message: { content: [{ type: 'tool_use', id: name, name, input }] } },
				user([{ type: 'tool_result', tool_use_id: name, content, is_error }])
			];

			const ask = user('이게 best practice에 부합함?');
			const url = 'https://docs.example.com/guide';
			const linked = `아니요. 기준은 ${url} 에 있습니다.`;
			const fetched = use('WebFetch', { url });

			setJudge('{"ask": true}');
			// 자료 없음, 검색만, 실패한 조회, 질문 전 조회, 로컬 주소는 원문 확인이 아님
			assert.match(stop([ask], '아니요. 제 판단입니다.'), /원문을 연 기록이 없습니다/);
			assert.match(stop([ask], linked), /"block"/);
			assert.match(stop([ask, ...use('WebSearch', { query: 'x' }, url)], linked), /"block"/);
			assert.match(stop([ask, ...use('WebFetch', { url }, '403', true)], linked), /"block"/);
			assert.match(stop([...fetched, ask], linked), /"block"/);
			assert.match(
				stop([ask, ...use('Bash', { command: 'curl http://localhost:3000' })], linked),
				/"block"/
			);
			assert.match(stop([ask], '확인할 수 없습니다.'), /"block"/);

			// 원문을 열었으면 답변 링크가 그 원문과 같은 호스트여야 함
			assert.match(stop([ask, ...fetched], '아니요.'), /링크가 없습니다/);
			assert.match(stop([ask, ...fetched], '아니요. https://other.example.org/a'), /"block"/);
			rmSync(called, { force: true });
			for (const [name, input, content] of [
				['WebFetch', { url }],
				['Agent', { subagent_type: 'web-fetch', prompt: `Read ${url}` }],
				['Bash', { command: `curl -sL ${url}` }],
				['mcp__playwright__browser_navigate', { url }],
				['mcp__context7__query-docs', { libraryId: '/a/b', query: 'q' }, `Source: ${url}`]
			]) {
				assert.equal(stop([ask, ...use(name, input, content)], linked), '', name);
			}

			assert.equal(stop([ask, ...fetched], '확인할 수 없습니다. 기준을 찾지 못했습니다.'), '');
			assert.equal(existsSync(called), false);

			// 작업 중 메시지는 문자열과 이미지가 붙은 블록 목록 두 형태로 남음
			for (const prompt of [
				'이게 best practice임?',
				[{ type: 'text', text: '[Image #1] 이게 best practice임?' }, { type: 'image', source: {} }]
			]) {
				assert.match(stop([user('이거 고쳐'), ...fetched, queued(prompt)], linked), /"block"/);
				assert.equal(stop([user('이거 고쳐'), queued(prompt), ...fetched], linked), '');
			}

			assert.match(
				stop(
					[user('진행해'), { ...user([]), toolUseResult: { answers: { q: 'best practice가 뭔데?' } } }],
					'이렇게 합니다.'
				),
				/"block"/
			);

			// 뒤에 온 다른 질문이 앞 질문의 판정을 가리지 않음
			assert.match(
				stop([ask, queued('best practice는 찾아보고 답한거임?')], '아니요.'),
				/"block"/
			);
			assert.match(readFileSync(called, 'utf8'), /부합함\?\n---\n/);

			// 재시도와 이미 막은 질문은 다시 막지 않음
			assert.equal(stop([ask], '아니요.', { stop_hook_active: true }), '');

			const reason = JSON.parse(stop([ask], '아니요.')).reason;
			const notice = {
				...user('<task-notification>done</task-notification>'),
				origin: { kind: 'task-notification' }
			};

			assert.match(stop([ask, notice], '완료했습니다.'), /"block"/);
			assert.equal(
				stop(
					[ask, { ...user(`Stop hook feedback:\n${reason}`), isMeta: true }, notice],
					'완료했습니다.'
				),
				''
			);
			assert.equal(stop([ask, ...fetched, reply(linked), notice], '완료했습니다.'), '');

			// 의문형이 없거나 붙여넣은 글이면 판정기를 부르지 않음
			rmSync(called, { force: true });
			for (const text of [
				'그럼 best practice대로 해',
				'<pasted_content id="a1">\n이게 best practice임?\n</pasted_content id="a1">\n이거 요약해',
				'이 버튼 왜 있음?'
			]) {
				assert.equal(stop([user(text)], '했습니다.'), '', text);
			}

			assert.equal(existsSync(called), false);

			// 의문형이 섞인 지시와 훅 이야기는 판정기가 질문이 아니라고 하면 통과
			setJudge('{"ask": false}');
			assert.equal(stop([user('best practice를 물으면 막는 훅은 어떻게 동작해?')], '설명입니다.'), '');
			assert.equal(existsSync(called), true);
			setJudge('응답 실패');
			assert.equal(stop([ask], '아니요.'), '');

			// Codex JSONL
			setJudge('{"ask": true}');

			const codex = payload => ({ type: 'response_item', payload });

			const codexAsk = codex({
				type: 'message',
				role: 'user',
				content: [{ type: 'input_text', text: '이게 best practice임?' }]
			});

			const search = codex({ type: 'web_search_call', action: { type: 'search', query: 'x' } });
			const open = codex({ type: 'web_search_call', action: { type: 'open_page', url } });

			assert.match(stop([codexAsk, search], linked), /"block"/);
			assert.equal(stop([codexAsk, search, open], linked), '');
			assert.equal(
				stop(
					[
						codexAsk,
						codex({
							type: 'custom_tool_call',
							name: 'exec',
							call_id: 'c1',
							input: `await tools.exec_command({cmd:"curl -sL ${url}"})`
						}),
						codex({ type: 'custom_tool_call_output', call_id: 'c1', output: '본문' })
					],
					linked
				),
				''
			);
		});
	});
}

for (const tool of ['.claude', '.codex'])
	test(`${tool} 질문 응답 훅이 같은 질문 묶음은 Stop에서 한 번만 막고 작업 중 질문이 추가되면 다시 판정`, () => {
		withTmp('portfolio-answer-each-', tmp => {
			const transcript = join(tmp, 'transcript.jsonl');
			const captured = join(tmp, 'prompt.txt');
			const bin = join(tmp, 'judge.sh');

			writeFileSync(
				bin,
				`#!/bin/sh\ncat >"${captured}"\necho '{"unanswered": "왜 순서를 바꿈?"}'\n`
			);
			chmodSync(bin, 0o755);

			const write = entries =>
				writeFileSync(transcript, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`);

			const call = input =>
				spawnSync('sh', [resolve(H, tool, 'hooks', 'require-answer-before-edit.sh')], {
					input: JSON.stringify({ session_id: 's1', transcript_path: transcript, ...input }),
					encoding: 'utf8',
					cwd: H,
					env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: bin }
				}).stdout.trim();

			const edit = {
				hook_event_name: 'PreToolUse',
				tool_name: 'Edit',
				tool_input: { file_path: 'a.md' }
			};

			const stop = { hook_event_name: 'Stop', last_assistant_message: '진행합니다.' };
			const start = { type: 'user', uuid: 'u1', message: { content: '왜 순서를 바꿈?' } };

			const queued = prompt => ({
				type: 'attachment',
				attachment: { type: 'queued_command', prompt }
			});

			write([start]);
			assert.equal(call(edit), '');
			assert.notEqual(call(stop), '');
			// 같은 질문 묶음은 Stop에서 한 번만 막음
			assert.equal(call(stop), '');
			// 작업 중 질문이 추가되면 묶음이 바뀌어 모든 질문을 다시 판정
			write([start, queued('이건 오탐임?')]);
			assert.notEqual(call(stop), '');
			assert.ok(readFileSync(captured, 'utf8').includes('이건 오탐임?'));
			assert.ok(readFileSync(captured, 'utf8').includes('왜 순서를 바꿈?'));
		});
	});

test('Codex 결정 질문 Stop 훅은 이전 질문에 답했어도 새 승인 요청을 막는다', () => {
	withTmp('codex-decision-question-', tmp => {
		const transcript = join(tmp, 'rollout.jsonl');
		const message = text => ({ payload: { type: 'message', role: 'user', content: [{ text }] } });
		const prompt = message('해당 경고도 함께 해결해');

		const reply = message(
			'<send_user_message_question_reply>[{"answer":"승인"}]</send_user_message_question_reply>'
		);

		const decide = (text, entries, stopHookActive = false) => {
			writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

			const result = spawnSync(
				'python3',
				[resolve(H, '.codex/hooks/require-ask-tool-for-decisions.py')],
				{
					input: JSON.stringify({
						last_assistant_message: text,
						transcript_path: transcript,
						stop_hook_active: stopHookActive
					}),
					encoding: 'utf8'
				}
			);

			assert.equal(result.status, 0, result.stderr);

			return result.stdout.trim() ? JSON.parse(result.stdout).decision : 'allow';
		};

		const approval = '승인해 주시면 기존 Vercel 종료 훅 한 건의 신뢰 기록만 갱신하겠습니다.';

		assert.equal(decide(approval, [prompt]), 'block');
		assert.equal(decide('이 변경을 적용할까요?', [prompt]), 'block');
		assert.equal(decide('사용할 티켓 번호를 알려주세요.', [prompt]), 'allow');
		assert.equal(decide('> 승인해 주세요.', [prompt]), 'allow');
		assert.equal(decide(approval, [prompt, reply]), 'block');
		assert.equal(decide('다음 변경도 승인해 주세요.', [prompt, reply]), 'block');
		assert.equal(decide('승인해 주신 변경을 반영했습니다.', [prompt, reply]), 'allow');
		assert.equal(decide(approval, [reply, prompt]), 'block');
		assert.equal(decide(approval, [prompt], true), 'allow');
		assert.equal(decide(`${approval} 다음 메시지 후 질문 창으로 묻겠습니다.`, [prompt]), 'allow');

		const config = JSON.parse(readFileSync(resolve(H, '.codex/hooks.json'), 'utf8'));

		assert.ok(
			config.hooks.Stop.some(group =>
				group.hooks.some(hook =>
					hook.command.includes('/.codex/hooks/require-ask-tool-for-decisions.py')
				)
			)
		);
	});
});

test('Codex 재질문 훅이 request_user_input_async 직접 입력 질문 뒤 수정을 막고 선택지 답과 새 메시지 뒤에는 허용', () => {
	withTmp('portfolio-codex-reask-', tmp => {
		const transcript = join(tmp, 'rollout.jsonl');

		const message = text => ({
			type: 'response_item',
			payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
		});

		const asked = {
			type: 'response_item',
			payload: {
				type: 'function_call',
				name: 'request_user_input_async',
				call_id: 'c1',
				arguments: JSON.stringify({
					questions: [{ title: '높이', question: '높이?', options: ['고정', '부모'] }]
				})
			}
		};

		const reply = answer =>
			message(
				`<send_user_message_question_reply>\nuser: ${JSON.stringify([{ answer, question: '높이?', questionItemId: JSON.stringify(['request_user_input_async', 'c1', 0]) }])}\n</send_user_message_question_reply>`
			);

		const decide = entries => {
			writeFileSync(transcript, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`);

			const { stdout } = spawnSync(
				'sh',
				[resolve(H, '.codex/hooks/block-reask-after-free-text-answer.sh')],
				{
					input: JSON.stringify({
						hook_event_name: 'PreToolUse',
						tool_name: 'Edit',
						transcript_path: transcript
					}),
					encoding: 'utf8',
					cwd: H,
					env
				}
			);

			return stdout.trim() ? JSON.parse(stdout).hookSpecificOutput.permissionDecision : 'allow';
		};

		assert.equal(
			decide([message('나머지 질문해'), asked, reply('레퍼런스는 어떻게 되어있음?')]),
			'deny'
		);
		assert.equal(decide([message('나머지 질문해'), asked, reply('고정')]), 'allow');
		assert.equal(
			decide([message('나머지 질문해'), asked, reply('왜 고정임?'), message('ㄱㄱ')]),
			'allow'
		);
		assert.equal(
			readFileSync(resolve(H, '.codex/hooks/block-reask-after-free-text-answer.sh'), 'utf8'),
			readFileSync(resolve(H, '.claude/hooks/block-reask-after-free-text-answer.sh'), 'utf8')
		);
	});
});

test('판정기 명령은 런타임별 하나로 정하고 effort는 모두 medium', () => {
	const pick = (script, transcript = '', runtime = '', codexHome = '') =>
		JSON.parse(
			spawnSync(
				'python3',
				[
					'-B',
					'-c',
					`import json,sys; sys.path.insert(0, ${JSON.stringify(resolve(H, '.harness'))}); from judge_command import judge_command, runtime; k = runtime(sys.argv[1], sys.argv[2]); print(json.dumps([k, judge_command(k, "P", "/o")[0]]))`,
					script,
					transcript
				],
				{
					encoding: 'utf8',
					env: { ...env, STOP_JUDGE_BIN: '', HARNESS_RUNTIME: runtime, CODEX_HOME: codexHome }
				}
			).stdout
		);

	const [claudeKind, claude] = pick('/p/.claude/hooks/x.sh');
	const [codexKind, codex] = pick('/p/.codex/hooks/x.sh');
	const [codexSessionKind] = pick('/p/.claude/hooks/x.sh', '/u/.codex/sessions/2026/r.jsonl');

	const [customCodexSessionKind] = pick(
		'/p/.claude/hooks/x.sh',
		'/u/orca/home/sessions/2026/r.jsonl',
		'',
		'/u/orca/home'
	);

	const [outsideCodexSessionKind] = pick(
		'/p/.claude/hooks/x.sh',
		'/u/orca/home/sessions-other/r.jsonl',
		'',
		'/u/orca/home'
	);

	const [agyKind, agy] = pick('/p/.codex/hooks/x.sh', '', 'antigravity');

	const [agyCustomSessionKind] = pick(
		'/p/.claude/hooks/x.sh',
		'/u/orca/home/sessions/2026/r.jsonl',
		'antigravity',
		'/u/orca/home'
	);

	assert.deepEqual(
		[claudeKind, codexKind, codexSessionKind, agyKind],
		['claude', 'codex', 'codex', 'antigravity']
	);
	assert.deepEqual(
		[customCodexSessionKind, outsideCodexSessionKind, agyCustomSessionKind],
		['codex', 'claude', 'antigravity']
	);
	assert.deepEqual(claude.slice(0, 8), [
		'claude',
		'-p',
		'--safe-mode',
		'--model',
		'haiku',
		'--effort',
		'medium',
		'--tools'
	]);
	assert.ok(codex.includes('gpt-6-luna') && codex.includes('model_reasoning_effort="medium"'));
	assert.ok(
		agy.includes('--sandbox') &&
			agy.includes('gemini-helium-medium') &&
			agy[agy.indexOf('--effort') + 1] === 'medium'
	);
});

test('Codex 검증 훅이 프로젝트 타입 검사와 실행 가능한 테스트를 요구한다', () => {
	const repo = mkdtempSync(join(marks, 'workflow-gate-'));

	const git = (...args) => {
		const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });

		assert.equal(result.status, 0, result.stderr);
	};

	git('init', '-q');

	mkdirSync(join(repo, '.harness'));
	mkdirSync(join(repo, 'src'));

	const lint = ['pnpm', 'exec', 'eslint', '.', '--max-warnings', '0'];
	const typecheck = ['pnpm', 'exec', 'tsc', '-b', '--pretty', 'false'];
	const manifest = join(repo, 'package.json');
	const source = join(repo, 'src/sample.ts');

	writeFileSync(
		join(repo, '.harness/checks.json'),
		JSON.stringify({ lint: [lint], typecheck: [typecheck] })
	);
	writeFileSync(join(repo, '.harness/sample.test.mjs'), '');
	writeFileSync(manifest, JSON.stringify({ scripts: { lint: 'eslint .' } }));
	git('add', '.harness', 'package.json');
	git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');

	writeFileSync(source, 'export const value = 1;\n');
	git('add', 'src/sample.ts');

	const runGate = (event, command, extra = {}) => {
		const result = spawnSync('python3', [resolve(H, '.codex/hooks/workflow-gate.py')], {
			cwd: repo,
			encoding: 'utf8',
			env: { ...env, CODEX_WORKFLOW_GATE_DIR: join(marks, 'workflow-gate-state') },
			input: JSON.stringify({
				hook_event_name: event,
				cwd: repo,
				session_id: 'project-checks',
				tool_name: 'Bash',
				tool_input: { command },
				...extra
			})
		});

		assert.equal(result.status, 0, result.stderr);

		return result.stdout;
	};

	const record = (command, exitCode = 0) => {
		const extra = { tool_use_id: command };

		runGate('PreToolUse', command, extra);
		runGate('PostToolUse', command, { ...extra, tool_response: { exit_code: exitCode } });
	};

	const commit = () => runGate('PreToolUse', 'git commit -m fixture');

	const recordAvailableChecks = () => {
		record(lint.join(' '));
		record(typecheck.join(' '));
		record('node --test .harness/*.test.mjs');
	};

	assert.match(commit(), /harness, lint, typecheck/);
	recordAvailableChecks();
	assert.equal(commit(), '');
	record(typecheck.join(' '), 1);
	assert.match(commit(), /typecheck/);
	record(typecheck.join(' '));
	writeFileSync(source, 'export const value = 2;\n');
	git('add', 'src/sample.ts');
	assert.match(commit(), /harness, lint, typecheck/);

	writeFileSync(manifest, JSON.stringify({ scripts: { test: 'node --test' } }));
	git('add', 'package.json');
	recordAvailableChecks();
	assert.match(commit(), /검증이 끝나지 않았습니다: test/);
	record('pnpm test');
	assert.equal(commit(), '');
});

test('Codex 조회 차단은 실제 사용자 금지 문장에 근거한다', () => {
	withTmp('codex-read-scope-', tmp => {
		const gate = resolve(H, '.codex/hooks/workflow-gate.py');

		const program = [
			'import runpy, sys',
			'names = runpy.run_path(sys.argv[1])',
			'action = {"mutate": False, "command_kind": [["rg"]]}',
			'assert names["read_restrictions"](["동기화 충돌을 확인해"], action) == []',
			'assert names["read_restrictions"](["검사기는 파일 읽기나 명령 실행은 하지 않는다."], action) == []',
			'assert names["read_restrictions"](["설정 파일은 읽지 마"], action) == ["설정 파일은 읽지 마"]',
			'action["mutate"] = True',
			'assert names["read_restrictions"](["설정 파일은 읽지 마"], action) == []'
		].join('\n');

		const result = spawnSync('python3', ['-c', program, gate], {
			cwd: tmp,
			encoding: 'utf8',
			env
		});

		assert.equal(result.status, 0, result.stderr);
	});
});

test('Codex 종료 훅은 현재 턴의 진행 중 작업과 전체 완료 보고를 대조한다', () => {
	withTmp('codex-stop-completion-', tmp => {
		const transcript = join(tmp, 'transcript.jsonl');
		const gate = resolve(H, '.codex/hooks/workflow-gate.py');

		const program =
			'import runpy,sys; print(runpy.run_path(sys.argv[1])["open_step_at_completion"](sys.argv[2],sys.argv[3]) or "")';

		const user = { type: 'user_message', message: '충돌을 수정하고 검사해' };

		const plan = status => [
			{
				type: 'function_call',
				name: 'update_plan',
				call_id: 'plan',
				arguments: JSON.stringify({ plan: [{ step: 'Hanwha 하네스 검사', status }] })
			},
			{ type: 'function_call_output', call_id: 'plan', output: 'Plan updated' }
		];

		const question = {
			type: 'function_call',
			name: 'request_user_input_async',
			call_id: 'question'
		};

		const response = accepted => ({
			type: 'function_call_output',
			call_id: 'question',
			output: JSON.stringify({ accepted })
		});

		const check = (entries, answer = '모두 완료했습니다.') => {
			writeFileSync(transcript, entries.map(payload => JSON.stringify({ payload })).join('\n'));

			const result = spawnSync('python3', ['-c', program, gate, transcript, answer], {
				encoding: 'utf8',
				env
			});

			assert.equal(result.status, 0, result.stderr);

			return result.stdout.trim();
		};

		assert.equal(check([user, ...plan('in_progress')]), 'Hanwha 하네스 검사');
		assert.equal(
			check([user, ...plan('in_progress'), question, response(false)]),
			'Hanwha 하네스 검사'
		);
		assert.equal(check([user, ...plan('in_progress'), question, response(true)]), '');
		assert.equal(check([user, ...plan('in_progress'), ...plan('completed')]), '');
		assert.equal(check([user, ...plan('in_progress'), user]), '');
		assert.equal(check([user, ...plan('in_progress')], '모두 완료하지 못했습니다.'), '');
	});
});

test('Codex 종료 훅이 별도 작업 트리에서 검사한 최종 커밋의 근거를 찾는다', () => {
	const fixture = mkdtempSync(join(marks, 'committed-verification-'));
	const repo = join(fixture, 'main');
	const worktree = join(fixture, 'header');
	const otherRepo = join(fixture, 'other');
	const requestFile = join(fixture, 'judge-input.json');
	const judge = join(fixture, 'codex');

	mkdirSync(repo);
	writeFileSync(
		judge,
		'#!/usr/bin/env python3\nimport json, os, pathlib, sys\n' +
			'pathlib.Path(os.environ["GATE_REQUEST"]).write_text(sys.stdin.read())\n' +
			'pathlib.Path(sys.argv[sys.argv.index("-o") + 1]).write_text(json.dumps({"block": False, "reason": "fixture"}))\n'
	);
	chmodSync(judge, 0o755);

	const gateEnv = {
		...env,
		STOP_JUDGE_BIN: '',
		PATH: `${fixture}:${env.PATH}`,
		GATE_REQUEST: requestFile,
		CODEX_WORKFLOW_GATE_DIR: join(fixture, 'state'),
		CODEX_THREAD_ID: 'worktree-checks'
	};

	const hook = resolve(H, '.codex/hooks/workflow-gate.py');

	const execute = (cwd, binary, args, input) => {
		const result = spawnSync(binary, args, { cwd, env: gateEnv, encoding: 'utf8', input });

		assert.equal(result.status, 0, result.stderr);

		return result.stdout.trim();
	};

	const git = (cwd, ...args) =>
		execute(cwd, 'git', [
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.test',
			...args
		]);

	const lint = 'pnpm exec eslint . --max-warnings 0';
	const typecheck = 'pnpm exec tsc -b --pretty false';

	git(repo, 'init', '-q');
	mkdirSync(join(repo, '.harness'));
	mkdirSync(join(repo, 'src'));
	writeFileSync(
		join(repo, '.harness/checks.json'),
		JSON.stringify({ lint: [lint.split(' ')], typecheck: [typecheck.split(' ')] })
	);
	writeFileSync(join(repo, '.harness/sample.test.mjs'), '');
	writeFileSync(join(repo, 'package.json'), '{"scripts":{}}');
	writeFileSync(join(repo, 'src/sample.ts'), 'export const value = 1;\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-qm', 'init');
	git(repo, 'worktree', 'add', '--detach', worktree, 'HEAD');

	const runGate = (cwd, hookEvent, extra = {}) =>
		execute(
			cwd,
			'python3',
			[hook],
			JSON.stringify({
				hook_event_name: hookEvent,
				cwd,
				session_id: 'worktree-checks',
				...extra
			})
		);

	const record = (command, exitCode = 0) => {
		const event = {
			tool_name: 'Bash',
			tool_use_id: command,
			tool_input: { command }
		};

		runGate(worktree, 'PreToolUse', event);
		runGate(worktree, 'PostToolUse', { ...event, tool_response: { exit_code: exitCode } });
	};

	const stop = (cwd = repo, session = 'worktree-checks') => {
		runGate(cwd, 'UserPromptSubmit', { session_id: session, prompt: '최종 커밋을 검증해 보고해' });
		runGate(cwd, 'Stop', { session_id: session, last_assistant_message: '커밋 검사 통과' });

		return JSON.parse(readFileSync(requestFile, 'utf8')).verification;
	};

	writeFileSync(join(worktree, 'src/sample.ts'), 'export const value = 2;\n');
	git(worktree, 'add', 'src/sample.ts');
	record(lint);

	const unstagedInput = join(worktree, 'src/local.ts');

	writeFileSync(unstagedInput, 'export const local = true;\n');
	record(typecheck);
	rmSync(unstagedInput);
	execute(worktree, 'python3', [
		hook,
		'verify',
		'--',
		'node',
		'--test',
		'.harness/sample.test.mjs'
	]);
	git(worktree, 'commit', '-qm', 'header');

	const commit = git(worktree, 'rev-parse', 'HEAD');

	git(repo, 'merge', '--ff-only', commit);
	mkdirSync(join(repo, '.harness/__pycache__'));
	writeFileSync(join(repo, '.harness/__pycache__/judge_command.cpython-315.pyc'), 'cache');
	assert.equal(stop().committed, undefined);

	record(typecheck);
	assert.equal(stop().committed?.commit, commit);
	record(typecheck, 1);
	assert.equal(stop().committed, undefined);
	record(typecheck);
	git(repo, 'worktree', 'remove', worktree);

	const evidence = stop();

	assert.deepEqual(evidence.missing, ['harness']);
	assert.equal(evidence.committed.commit, commit);
	assert.deepEqual(Object.keys(evidence.committed.checks), ['harness', 'lint', 'typecheck']);
	for (const result of Object.values(evidence.committed.checks)) {
		assert.deepEqual(result, { snapshot: evidence.committed.snapshot, exit_code: 0 });
	}

	assert.match(
		runGate(repo, 'PreToolUse', {
			tool_name: 'Bash',
			tool_input: { command: 'git commit -m fixture' }
		}),
		/검증이 끝나지 않았습니다: harness/
	);
	assert.equal(stop(repo, 'different-session').committed, undefined);

	git(repo, 'clone', '-q', repo, otherRepo);
	assert.equal(stop(otherRepo).committed, undefined);

	const newInput = join(repo, 'src/untracked.ts');

	writeFileSync(newInput, 'export const untracked = true;\n');
	assert.equal(stop().committed, undefined);
	rmSync(newInput);

	writeFileSync(join(repo, 'src/sample.ts'), 'export const value = 3;\n');
	assert.equal(stop().committed, undefined);
	git(repo, 'add', 'src/sample.ts');
	git(repo, 'commit', '-qm', 'changed');
	assert.equal(stop().committed, undefined);
});

test('Codex request_user_input_async는 질문 응답 훅을 거치지 않고 청사진 선행 검사를 거친다', () => {
	withTmp('codex-ask-parity-', tmp => {
		const transcript = join(tmp, 'rollout.jsonl');
		const judge = join(tmp, 'judge.sh');

		writeFileSync(judge, '#!/bin/sh\ncat >/dev/null\necho \'{"unanswered": "왜 막힘?"}\'\n');
		chmodSync(judge, 0o755);

		const codexUser = text => ({
			type: 'response_item',
			payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
		});

		const codexAssistant = text => ({
			type: 'response_item',
			payload: {
				type: 'message',
				role: 'assistant',
				phase: 'final',
				content: [{ type: 'output_text', text }]
			}
		});

		const codexSkillCall = {
			type: 'response_item',
			payload: {
				type: 'function_call',
				name: 'exec_command',
				arguments: '{"cmd":"cat .agents/skills/harness-lab/SKILL.md"}'
			}
		};

		writeFileSync(transcript, `${JSON.stringify(codexUser('왜 막힘?'))}\n`);

		const answerCheck = spawnSync(
			'sh',
			[resolve(H, '.codex/hooks/require-answer-before-edit.sh')],
			{
				input: JSON.stringify({
					hook_event_name: 'PreToolUse',
					tool_name: 'request_user_input_async',
					tool_input: { questions: [{ question: '진행?', options: ['예'] }] },
					session_id: 'codex-ask-1',
					transcript_path: transcript
				}),
				encoding: 'utf8',
				env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judge }
			}
		);

		// PreToolUse 시점에는 같은 응답의 답을 볼 수 없어 질문 응답 훅은 판정하지 않음
		assert.equal(answerCheck.status, 0, answerCheck.stderr);
		assert.equal(answerCheck.stdout.trim(), '');

		const blueprintCheck = (
			entries,
			question = '이 청사진을 적용할까요?',
			options = ['승인', '취소']
		) => {
			writeFileSync(transcript, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`);

			return spawnSync(
				'sh',
				[resolve(H, '.codex/hooks/require-blueprint-before-harness-approval.sh')],
				{
					input: JSON.stringify({
						hook_event_name: 'PreToolUse',
						tool_name: 'request_user_input_async',
						tool_input: {
							questions: [{ question, options }]
						},
						transcript_path: transcript
					}),
					encoding: 'utf8'
				}
			);
		};

		const start = [codexUser('하네스 고쳐'), codexSkillCall];

		const blueprint = [
			'## 수정 청사진',
			'### 하네스 7요소',
			...['목표', '컨텍스트', '도구', '중간 산출물', '검증', '권한과 승인', '기록과 개선'].map(
				label => `| ${label} | 기존 훅의 역할 확인 |`
			),
			...[
				'사람의 작업 절차',
				'산출물 계약과 완료 기준',
				'실행 모드',
				'Agent 역할표와 선정 이유',
				'Skill 목록',
				'Orchestrator 흐름'
			].flatMap(label => [`### ${label}`, '기존 Codex 훅을 수정하고 시험합니다.']),
			'### 테스트 프롬프트',
			'- 정상: 완성된 청사진 뒤 승인',
			'- 애매함: 일반 질문',
			'- 실패 위험: 청사진 누락'
		].join('\n');

		assert.equal(blueprintCheck([...start, codexUser('진행')]).status, 2);
		assert.equal(blueprintCheck(start, `${blueprint}\n적용할까요?`).status, 2);
		assert.equal(
			blueprintCheck(start, '어느 저장소를 확인할까요?', ['Amore', 'waveness']).status,
			0
		);
		assert.equal(blueprintCheck([...start, codexAssistant(blueprint)]).status, 2);

		const incomplete = blueprint.replace(
			'### 실행 모드\n기존 Codex 훅을 수정하고 시험합니다.\n',
			''
		);

		const denied = blueprintCheck([...start, codexAssistant(incomplete), codexUser('검토함')]);

		assert.equal(denied.status, 2);
		assert.match(denied.stderr, /누락: 실행 모드/);

		const plan = {
			skill: 'harness-lab',
			root: H,
			changes: [
				{
					before_sha256: { 'harness/example.sh': 'a'.repeat(64) },
					edit_sha256: 'b'.repeat(64)
				}
			]
		};

		const approvalPlan = `<harness-plan>${JSON.stringify(plan)}</harness-plan>`;
		const shownPlan = body => [...start, codexAssistant(body), codexUser('검토함')];

		const visibleCommentary = value => ({
			...codexAssistant(value),
			payload: { ...codexAssistant(value).payload, phase: 'commentary' }
		});

		const boldBlueprint = blueprint
			.replace(/^### ([^\n]+)$/gm, '**$1**')
			.replace(/\| ([^|]+) \| 기존 훅의 역할 확인 \|/g, '- $1: 기존 훅의 역할 확인');

		assert.equal(
			blueprintCheck([...start, visibleCommentary(`${boldBlueprint}\n${approvalPlan}`)]).status,
			0
		);
		assert.equal(
			blueprintCheck([
				...start,
				visibleCommentary(
					`${boldBlueprint.replace('**실행 모드**\n기존 Codex 훅을 수정하고 시험합니다.\n', '')}\n${approvalPlan}`
				)
			]).status,
			2
		);

		const inlineCases = boldBlueprint.replace(
			'- 정상: 완성된 청사진 뒤 승인\n- 애매함: 일반 질문\n- 실패 위험: 청사진 누락',
			'정상: 완료. 애매함: 일반 질문. 실패 위험: 누락.'
		);

		assert.equal(
			blueprintCheck([...start, visibleCommentary(`${inlineCases}\n${approvalPlan}`)]).status,
			0
		);

		const stopBlueprint = (answer, active = false) => {
			writeFileSync(
				transcript,
				[...start, codexUser('청사진 제시해')].map(entry => JSON.stringify(entry)).join('\n')
			);

			return spawnSync(
				'sh',
				[resolve(H, '.codex/hooks/require-blueprint-before-harness-approval.sh')],
				{
					input: JSON.stringify({
						hook_event_name: 'Stop',
						transcript_path: transcript,
						last_assistant_message: answer,
						stop_hook_active: active
					}),
					encoding: 'utf8'
				}
			).stdout;
		};

		const noTitle = blueprint.replace('## 수정 청사진\n', '');

		assert.equal(blueprintCheck(shownPlan(`${noTitle}\n${approvalPlan}`)).status, 0);

		const noTitleMissingElements = noTitle.replace(/### 하네스 7요소\n(?:\|[^\n]*\n){7}/, '');

		assert.equal(
			blueprintCheck([
				...shownPlan(`${blueprint}\n${approvalPlan}`),
				codexAssistant(`${noTitleMissingElements}\n${approvalPlan}`),
				codexUser('검토함')
			]).status,
			2
		);

		const noTitleIncomplete = noTitle.replace(
			'### 실행 모드\n기존 Codex 훅을 수정하고 시험합니다.\n',
			''
		);

		assert.equal(
			blueprintCheck([
				...shownPlan(`${blueprint}\n${approvalPlan}`),
				codexAssistant(`${noTitleIncomplete}\n${approvalPlan}`),
				codexUser('검토함')
			]).status,
			2
		);
		assert.equal(blueprintCheck(shownPlan(blueprint)).status, 2);
		assert.equal(blueprintCheck(shownPlan(`${blueprint}\n${approvalPlan}`)).status, 0);
		assert.match(
			blueprintCheck(shownPlan(`${blueprint}\n${approvalPlan.replace('b'.repeat(64), 'invalid')}`))
				.stderr,
			/edit_sha256/
		);
		assert.equal(stopBlueprint(blueprint), '');
		assert.match(stopBlueprint(incomplete), /누락.*실행 모드/);
		assert.match(stopBlueprint(`${blueprint}\n이 변경을 승인하시겠습니까?`), /edit_sha256/);
		assert.equal(stopBlueprint(`${blueprint}\n${approvalPlan}\n이 변경을 승인하시겠습니까?`), '');
		assert.equal(stopBlueprint(incomplete, true), '');

		assert.equal(
			blueprintCheck([...shownPlan(`${blueprint}\n${approvalPlan}`), codexSkillCall]).status,
			0
		);
		assert.equal(
			blueprintCheck([
				...shownPlan(`${blueprint}\n${approvalPlan}`),
				codexUser('다른 훅을 새로 수정해'),
				codexSkillCall
			]).status,
			2
		);
		assert.equal(
			blueprintCheck([...shownPlan(`${incomplete}\n${approvalPlan}`), codexSkillCall]).status,
			2
		);

		// 같은 작업에서 스킬을 다시 읽어도 화면에 제시한 청사진을 잃지 않음
		assert.equal(
			blueprintCheck([
				...start,
				codexAssistant(`${blueprint}\n${approvalPlan}`),
				codexUser('이어서 진행해'),
				codexSkillCall
			]).status,
			0
		);
		// 새로운 작업의 스킬 재독에는 이전 작업의 청사진을 재사용하지 않음
		assert.equal(
			blueprintCheck([
				...start,
				codexAssistant(blueprint),
				codexUser('다른 훅을 새로 수정해'),
				codexSkillCall
			]).status,
			2
		);
		assert.equal(
			blueprintCheck([
				...start,
				codexAssistant(incomplete),
				codexUser('이어서 진행해'),
				codexSkillCall
			]).status,
			2
		);

		const codexConfig = JSON.parse(readFileSync(resolve(H, '.codex/hooks.json'), 'utf8'));
		const preTools = JSON.stringify(codexConfig.hooks.PreToolUse);

		assert.ok(!preTools.includes('require-answer-before-edit'));
		assert.ok(preTools.includes('require-blueprint-before-harness-approval.sh'));
		assert.ok(preTools.includes('request_user_input_async'));
	});
});

for (const tool of ['.claude', '.codex']) {
	test(`${tool} require-korean-todo 훅이 영문 전용 체크리스트를 차단하고 한글 항목을 허용한다`, () => {
		// TodoWrite
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'TodoWrite',
				tool_input: {
					todos: [
						{ content: 'Run unit tests', activeForm: 'Running unit tests', status: 'in_progress' }
					]
				}
			}).status,
			2
		);
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'TodoWrite',
				tool_input: {
					todos: [
						{
							content: '유닛 테스트 실행',
							activeForm: '유닛 테스트 실행 중',
							status: 'in_progress'
						}
					]
				}
			}).status,
			0
		);

		// TaskCreate / TaskUpdate
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'TaskCreate',
				tool_input: { subject: 'Fix login bug', description: 'details' }
			}).status,
			2
		);
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'TaskCreate',
				tool_input: { subject: '로그인 버그 수정', description: 'JWT token check' }
			}).status,
			0
		);
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'TaskUpdate',
				tool_input: { taskId: '1', status: 'completed' }
			}).status,
			0
		);
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'TaskUpdate',
				tool_input: { taskId: '1', subject: 'Update docs' }
			}).status,
			2
		);

		// Codex update_plan
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'update_plan',
				tool_input: { plan: [{ step: 'Check git diff', status: 'in_progress' }] }
			}).status,
			2
		);
		assert.equal(
			run(tool, 'require-korean-todo', {
				hook_event_name: 'PreToolUse',
				tool_name: 'update_plan',
				tool_input: { plan: [{ step: 'git diff 확인', status: 'in_progress' }] }
			}).status,
			0
		);
	});
}

test('Claude·Codex 훅 설정에 require-korean-todo가 등록돼 있다', () => {
	const claudePre = JSON.stringify(
		JSON.parse(readFileSync(resolve(H, '.claude/settings.json'), 'utf8')).hooks.PreToolUse
	);

	const codexPre = JSON.stringify(
		JSON.parse(readFileSync(resolve(H, '.codex/hooks.json'), 'utf8')).hooks.PreToolUse
	);

	assert.ok(claudePre.includes('TodoWrite|TaskCreate|TaskUpdate'));
	assert.ok(claudePre.includes('require-korean-todo.sh'));
	assert.ok(codexPre.includes('update_plan'));
	assert.ok(codexPre.includes('require-korean-todo.sh'));
});

test('구현 작업자 승인 훅이 선언 누락·선언 초과·질문 창 없는 병렬 스폰을 차단한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'parallel-implementers-'));

	try {
		const transcript = join(fixture, 'transcript.jsonl');

		const decide = (tool, tool_input, entries) => {
			writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n'));

			return run(tool, 'require-approval-for-parallel-implementers', {
				tool_input,
				transcript_path: transcript,
				tool_use_id: 'now'
			}).status;
		};

		const user = { type: 'user', message: { content: '구현해' } };

		const ask = (question, answer) => ({
			type: 'user',
			message: { content: [{ type: 'tool_result', content: 'answered' }] },
			toolUseResult: {
				questions: [{ question, options: [{ label: '예', description: '' }] }],
				answers: { [question]: answer }
			}
		});

		const front = count => ({
			subagent_type: 'frontend-developer',
			prompt: `작업자 수: ${count}\n구현`
		});

		const spawned = input => ({
			type: 'assistant',
			message: { content: [{ type: 'tool_use', id: 'before', name: 'Agent', input }] }
		});

		const approved = ask('구현 작업자 2명 병렬로 나눌까요?', '예');

		assert.equal(decide('.claude', front(2), [user, approved, spawned(front(2))]), 0);
		assert.equal(decide('.claude', front(1), [user, spawned(front(1))]), 2);
		assert.equal(decide('.claude', front(3), [{ type: 'user', message: { content: 'ㄱㄱ' } }]), 2);
		assert.equal(
			decide('.claude', front(2), [user, ask('작업자 2명 병렬?', '아니요, 한 명으로')]),
			2
		);
		assert.equal(decide('.claude', { subagent_type: 'bug-fixer', prompt: '수정' }, [user]), 2);
		assert.equal(decide('.claude', { subagent_type: 'code-reviewer', prompt: '리뷰' }, [user]), 0);
		assert.equal(decide('.claude', front(1), [spawned(front(1)), user]), 0);

		const result = (id, is_error) => ({
			type: 'user',
			message: {
				content: [
					{ type: 'tool_result', tool_use_id: id, is_error, content: 'PreToolUse:Agent hook error' }
				]
			}
		});

		assert.equal(decide('.claude', front(1), [user, spawned(front(1)), result('before', true)]), 0);
		assert.equal(
			decide('.claude', front(1), [user, spawned(front(1)), result('before', false)]),
			2
		);
		assert.equal(decide('.claude', front(1), [user, spawned(front(1)), result('other', true)]), 2);

		const notice = id =>
			`<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`;

		const queued = prompt => ({ type: 'attachment', attachment: { type: 'queued_command', prompt } });

		for (const done of [
			{ type: 'queue-operation', operation: 'enqueue', content: notice('before') },
			queued(notice('before')),
			{ type: 'user', message: { content: notice('before') } },
			{ ...result('before', false), toolUseResult: { status: 'completed' } }
		]) {
			assert.equal(decide('.claude', front(1), [user, spawned(front(1)), done]), 0);
		}

		for (const running of [
			queued(notice('other')),
			queued(`완료 알림 예시: ${notice('before')}`),
			{ ...result('before', false), toolUseResult: { status: 'async_launched' } }
		]) {
			assert.equal(decide('.claude', front(1), [user, spawned(front(1)), running]), 2);
		}

		for (const role of ['project-manager', 'designer']) {
			const writer = { subagent_type: role, isolation: 'worktree', prompt: '문서 작성' };

			assert.equal(decide('.claude', writer, [user]), 0);
			assert.equal(decide('.claude', front(1), [user, spawned(writer)]), 0);
		}

		assert.equal(
			decide('.claude', { subagent_type: 'claude', isolation: 'worktree', prompt: '구현' }, [user]),
			2
		);

		const titled = ask('에이전트 2명이 동시에 작성할까요?', '예');

		assert.equal(decide('.claude', front(2), [user, titled]), 2);
		titled.toolUseResult.questions[0].header = '병렬 작성';
		assert.equal(decide('.claude', front(2), [user, titled]), 0);

		const call = (name, args, id) => ({
			payload: { type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) }
		});

		const codexUser = {
			payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '구현해' }] }
		};

		const reply = (id, answer) => ({
			payload: {
				type: 'message',
				role: 'user',
				content: [
					{
						type: 'input_text',
						text: `<send_user_message_question_reply>${JSON.stringify([
							{ questionItemId: JSON.stringify(['q', id, 0]), answer }
						])}`
					}
				]
			}
		});

		const codexFront = (count, note = '구현') => ({
			agent_type: 'frontend-developer',
			message: `작업자 수: ${count}\n${note}`
		});

		const codexAsk = call(
			'request_user_input_async',
			{ questions: [{ question: '구현 작업자 2명 병렬로 나눌까요?' }] },
			'q1'
		);

		assert.equal(
			decide('.codex', codexFront(2), [
				codexUser,
				codexAsk,
				reply('q1', '예'),
				call('spawn_agent', codexFront(2), 's1')
			]),
			0
		);
		assert.equal(
			decide('.codex', codexFront(1), [
				codexUser,
				call('spawn_agent', codexFront(1, '다른 범위'), 's1')
			]),
			2
		);
		assert.equal(
			decide('.codex', codexFront(1), [codexUser, call('spawn_agent', codexFront(1), 's1')]),
			0
		);
		assert.equal(
			decide('.codex', { agent_type: 'code-reviewer', message: '리뷰' }, [codexUser]),
			0
		);

		const output = (id, text) => ({
			payload: { type: 'function_call_output', call_id: id, output: text }
		});

		const other = codexFront(1, '다른 범위');

		assert.equal(
			decide('.codex', codexFront(1), [
				codexUser,
				call('spawn_agent', other, 's1'),
				output('s1', 'Tool call blocked by PreToolUse hook: 차단')
			]),
			0
		);
		assert.equal(
			decide('.codex', codexFront(1), [
				codexUser,
				call('spawn_agent', other, 's1'),
				output('s1', 'error: failed')
			]),
			2
		);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test('Codex는 연결된 혼합 질문과 검토 보고의 판정 시점을 구분한다', () => {
	withTmp('codex-mixed-verdict-', tmp => {
		const transcript = join(tmp, 'transcript.jsonl');
		const judge = join(tmp, 'judge.sh');
		const primary = '이 정책을 훅으로 강제할 수 있나요?';
		const related = '기존 훅이 이 정책을 강제하는 거 맞나요?';
		const unrelated = '프로젝트 동기화가 끝난 거 맞나요?';

		const decision = secondary => ({
			primary: { text: primary, kind: 'feasibility', target: '정책' },
			secondary: { text: secondary, kind: 'confirmation', target: '정책' },
			same_target: secondary === related
		});

		const entry = (role, text) => ({
			payload: { role, type: 'message', content: [{ type: 'text', text }] }
		});

		const hook = data =>
			spawnSync('sh', [resolve(H, '.codex/hooks/require-feasibility-verdict.sh')], {
				input: JSON.stringify({ session_id: 'mixed', transcript_path: transcript, ...data }),
				encoding: 'utf8',
				env: { ...env, TMPDIR: tmp, STOP_JUDGE_BIN: judge }
			});

		const answer = (prompt, first, final = first) => {
			writeFileSync(
				transcript,
				[entry('user', prompt), entry('assistant', first)].map(JSON.stringify).join('\n')
			);
			hook({ hook_event_name: 'UserPromptSubmit', prompt });

			return hook({ hook_event_name: 'Stop', last_assistant_message: final }).stdout;
		};

		const setJudge = value => {
			writeFileSync(judge, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(value)}'\n`);
			chmodSync(judge, 0o755);
		};

		setJudge(decision(related));
		assert.equal(JSON.parse(answer(`${primary} ${related}`, '네.')).decision, 'block');
		assert.equal(answer(`${primary} ${related}`, '가능합니다. 그 규칙도 존재합니다.'), '');
		setJudge(decision(unrelated));
		assert.equal(answer(`${primary} ${unrelated}`, '네.'), '');

		const report = '훅으로 강제할 수 있는지 검토 후 보고해';

		assert.equal(answer(report, '확인하겠습니다.', '가능합니다. 검토 근거입니다.'), '');
		assert.equal(JSON.parse(answer(report, '가능합니다.', '검토 결과입니다.')).decision, 'block');
	});
});

test('Codex CodeRabbit 리뷰에서 요청한 Jira 이슈의 읽기만 허용한다', () => {
	withTmp('coderabbit-atlassian-', tmp => {
		const transcript = join(tmp, 'transcript.jsonl');
		const entry = text => ({ payload: { role: 'user', type: 'message', content: text } });

		const hook = (prompts, operation, toolInput = {}) => {
			writeFileSync(transcript, prompts.map(entry).map(JSON.stringify).join('\n'));

			return spawnSync('python3', [resolve(H, '.codex/hooks/restrict-triage-atlassian.py')], {
				input: JSON.stringify({
					hook_event_name: 'PreToolUse',
					transcript_path: transcript,
					tool_name: `mcp__codex_apps__atlassian_${operation}`,
					tool_input: toolInput
				}),
				encoding: 'utf8'
			}).stdout;
		};

		const review = '$coderabbit-triage main 기준으로 리뷰 진행해';

		assert.match(hook([review, '이어서 작업해'], 'getaccessibleatlassianresources'), /deny/);
		assert.match(
			hook([review, '왜 ITD-8111 Jira 조회함?'], 'getjiraissue', { issueIdOrKey: 'ITD-8111' }),
			/deny/
		);

		const allowed = [review, 'ITD-8111 Jira 본문도 확인해'];

		assert.equal(hook(allowed, 'getjiraissue', { issueIdOrKey: 'ITD-8111' }), '');
		assert.match(hook(allowed, 'getjiraissue', { issueIdOrKey: 'ITD-7111' }), /deny/);
		assert.match(hook(allowed, 'editjiraissue', { issueIdOrKey: 'ITD-8111' }), /deny/);
		assert.equal(
			hook(['ITD-8111 Jira 본문을 확인해'], 'getjiraissue', { issueIdOrKey: 'ITD-8111' }),
			''
		);
	});
});
