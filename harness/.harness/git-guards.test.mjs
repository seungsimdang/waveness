import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const H = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('공용 소스·문서 검사가 작업 트리 대신 인덱스 내용을 확인한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-git-guards-'));

	const run = (command, args, expected = 0, extraEnv = {}) => {
		const result = spawnSync(command, args, {
			cwd: fixture,
			encoding: 'utf8',
			env: {
				...Object.fromEntries(
					Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
				),
				...extraEnv
			}
		});

		assert.equal(result.status, expected, `${result.stdout}\n${result.stderr}`);
	};

	try {
		cpSync(join(H, '.harness'), join(fixture, 'scripts'), { recursive: true });
		mkdirSync(join(fixture, 'src/app'), { recursive: true });
		run('git', ['init', '-q']);
		run('git', ['config', 'user.name', 'SeungHyun Lee']);
		run('git', ['config', 'user.email', 'test@example.com']);

		const source = join(fixture, 'src/app/page.tsx');

		writeFileSync(source, 'export const text = "clean";\n');
		run('git', ['add', 'src/app/page.tsx']);
		run('sh', ['scripts/check-em-dash-in-source.sh', 'src/app/page.tsx']);
		run('sh', ['scripts/check-ephemeral-comment-refs.sh', 'src/app/page.tsx']);
		writeFileSync(source, 'export const text = "bad — text";\n');
		run('git', ['add', 'src/app/page.tsx']);
		writeFileSync(source, 'export const text = "clean working tree";\n');
		run('sh', ['scripts/check-em-dash-in-source.sh', 'src/app/page.tsx'], 1);
		writeFileSync(source, '// code-review-1.md\nexport const text = "clean";\n');
		run('git', ['add', 'src/app/page.tsx']);
		run('sh', ['scripts/check-ephemeral-comment-refs.sh', 'src/app/page.tsx'], 1);

		const doc = join(fixture, 'sample.md');

		writeFileSync(doc, 'A complete paragraph.\n');
		run('git', ['add', 'sample.md']);
		run('sh', ['scripts/check-markdown-line-wrap.sh', 'sample.md']);
		writeFileSync(doc, 'A paragraph broken\nin the middle.\n');
		run('git', ['add', 'sample.md']);
		run('sh', ['scripts/check-markdown-line-wrap.sh', 'sample.md'], 1);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});

test('작업 브랜치에서 기준 브랜치 역방향 git merge를 차단하고 정방향 병합은 허용한다', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'portfolio-git-merge-guard-'));
	const cleanEnv = {
		...Object.fromEntries(
			Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
		)
	};

	const runGit = args => {
		const result = spawnSync('git', args, {
			cwd: fixture,
			encoding: 'utf8',
			env: cleanEnv
		});

		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	};

	const runGuard = (scriptRelPath, command, expectedStatus) => {
		const result = spawnSync('sh', [join(H, scriptRelPath)], {
			cwd: fixture,
			encoding: 'utf8',
			input: JSON.stringify({ tool_input: { command } }),
			env: cleanEnv
		});

		assert.equal(
			result.status,
			expectedStatus,
			`${scriptRelPath} [${command}] status=${result.status}: ${result.stdout}\n${result.stderr}`
		);
	};

	try {
		runGit(['init', '-q', '-b', 'develop']);
		runGit(['config', 'user.name', 'SeungHyun Lee']);
		runGit(['config', 'user.email', 'test@example.com']);
		writeFileSync(join(fixture, 'README.md'), 'init\n');
		runGit(['add', 'README.md']);
		runGit(['commit', '-q', '-m', 'chore: init']);
		runGit(['checkout', '-q', '-b', 'feature/sample']);

		for (const script of ['.claude/hooks/git-safety-guard.sh', '.codex/hooks/git-safety-guard.sh']) {
			runGuard(script, 'git merge develop', 2);
			runGuard(script, 'git merge origin/develop --no-edit', 2);
			runGuard(script, 'git merge --no-ff main', 2);
			runGuard(script, 'git merge --abort', 0);
			runGuard(script, 'git rebase develop', 0);
			runGuard(script, 'git merge-base develop HEAD', 0);
			runGuard(script, 'git merge-base develop HEAD; git merge develop', 2);
		}

		runGit(['checkout', '-q', 'develop']);
		for (const script of ['.claude/hooks/git-safety-guard.sh', '.codex/hooks/git-safety-guard.sh']) {
			runGuard(script, 'git merge --no-ff feature/sample', 0);
		}
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});
