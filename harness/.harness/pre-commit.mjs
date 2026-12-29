// 로컬 커밋과 PR에서 같은 검사를 실행하고 스테이징 기반 검사의 CI 입력을 구성
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const command = (args, cwd, env = process.env) => {
	const result = spawnSync(args[0], args.slice(1), { cwd, env, stdio: 'inherit' });

	if (result.error || result.status !== 0)
		throw new Error(`검사 실패: ${args.join(' ')} (${result.error?.message ?? result.status})`);
};

const commands = (value, label) => {
	if (
		!Array.isArray(value) ||
		!value.length ||
		value.some(
			args =>
				!Array.isArray(args) || !args.length || args.some(arg => typeof arg !== 'string' || !arg)
		)
	)
		throw new Error(`${label}: 비어 있지 않은 명령 배열 필요`);

	return value;
};

export function checkPlan(root) {
	const file = join(root, '.harness/checks.json');

	const hub =
		existsSync(join(root, 'bin/harness.mjs')) &&
		existsSync(join(root, 'harness/.harness')) &&
		!existsSync(join(root, 'package.json'));

	if (hub) {
		const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};

		return {
			hub: true,
			identity: config?.identity,
			tasks: [
				[
					process.execPath,
					'--test',
					...readdirSync(join(root, 'bin'))
						.filter(name => name.endsWith('.test.mjs'))
						.map(name => `bin/${name}`),
					...readdirSync(join(root, 'harness/.harness'))
						.filter(name => name.endsWith('.test.mjs'))
						.map(name => `harness/.harness/${name}`)
				]
			]
		};
	}

	const tests = readdirSync(join(root, '.harness'))
		.filter(name => name.endsWith('.test.mjs'))
		.map(name => `.harness/${name}`);

	if (!tests.length) throw new Error('공용 하네스 테스트 없음');

	// 문서 전용 등 JS 도구가 없는 프로젝트는 lint·타입 검사 대상이 없어 하네스 테스트만 실행
	if (!existsSync(file) && !existsSync(join(root, 'package.json')))
		return { stagedTasks: new Set(), tasks: [[process.execPath, '--test', ...tests]] };

	if (!existsSync(file))
		throw new Error('.harness/checks.json 없음: node .harness/install-checks.mjs 실행 필요');

	const config = JSON.parse(readFileSync(file, 'utf8'));

	// 기존 프로젝트 설정도 공용 실행기를 거쳐 Biome와 빈 줄 검사를 함께 실행한다.
	const lint = commands(config.lint, 'lint').map(args => {
		const index = args.indexOf('biome');

		if (
			index >= 0 &&
			['', 'pnpm exec', 'npm exec --', 'npm exec', 'npx'].includes(args.slice(0, index).join(' '))
		)
			return ['node', '.harness/biome-check.mjs', ...args.slice(index + 1)];

		return args;
	});

	// 경고 차단 옵션은 프로젝트 설정에서도 빠뜨릴 수 없도록 확인
	if (
		!lint.some(
			args =>
				((args.includes('biome') || args.includes('.harness/biome-check.mjs')) &&
					args.includes('--error-on-warnings')) ||
				(args.includes('eslint') &&
					(args.includes('--max-warnings=0') ||
						args.some((arg, i) => arg === '--max-warnings' && args[i + 1] === '0'))) ||
				(args.includes('oxlint') && args.includes('--deny-warnings'))
		)
	)
		throw new Error(
			'lint에 Biome --error-on-warnings, ESLint --max-warnings 0, oxlint --deny-warnings 중 하나 필요'
		);

	const entries = config.extra ?? [];

	if (!Array.isArray(entries)) throw new Error('extra: 검사 목록 필요');

	const extras = entries.length
		? commands(
				entries.map(entry => entry.command ?? entry),
				'extra'
			)
		: [];

	const stagedTasks = new Set(
		entries.flatMap((entry, index) => (entry.staged === true ? [index] : []))
	);

	// 스테이징 파일만 보는 검사라 기존 위반이 있어도 변경하지 않은 파일은 차단하지 않음
	const tailwind = existsSync(join(root, '.harness/check-tailwind-lint.mjs'))
		? [['node', '.harness/check-tailwind-lint.mjs', '--staged']]
		: [];

	if (tailwind.length) stagedTasks.add(extras.length + lint.length);

	return {
		identity: config.identity,
		stagedTasks,
		tasks: [
			...extras,
			...lint,
			...tailwind,
			...commands(config.typecheck, 'typecheck'),
			[process.execPath, '--test', ...tests]
		]
	};
}

// 스테이징된 파일에 하네스 동기화 대상(.harness/paths)이 있는지 확인. `/`로 끝나면 하위 전체, `!`로 시작하면 제외
function harnessStaged(root) {
	const file = join(root, '.harness/paths');

	if (!existsSync(file)) return true;

	// 부분 커밋은 Git이 임시 인덱스를 넘기므로 훅의 GIT_ 환경을 그대로 사용
	const result = spawnSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
		cwd: root,
		encoding: 'utf8'
	});

	if (result.status !== 0) throw new Error('스테이징된 파일 조회 실패');

	const lines = readFileSync(file, 'utf8')
		.split('\n')
		.filter(line => line && !line.startsWith('#'));

	const hit = (path, rule) => (rule.endsWith('/') ? path.startsWith(rule) : path === rule);
	const included = lines.filter(line => !line.startsWith('!'));
	const excluded = lines.filter(line => line.startsWith('!')).map(line => line.slice(1));

	return result.stdout
		.split('\0')
		.some(
			path =>
				path &&
				included.some(rule => hit(path, rule)) &&
				!excluded.some(rule => hit(path, rule))
		);
}

export function runChecks(root, { ci = false, base, execute = command } = {}) {
	const plan = checkPlan(root);

	// 하네스 테스트는 결과가 하네스 파일에만 달려 있어 로컬에서는 그 파일을 바꾼 커밋에서만 실행. CI는 항상 전체 실행
	if (!ci && !plan.hub && !harnessStaged(root)) {
		plan.tasks = plan.tasks.slice(0, -1);
		console.log('하네스 파일 변경이 없어 하네스 테스트를 건너뜀 (PR의 CI에서 실행)');
	}

	const plainEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };

	for (const key of Object.keys(plainEnv)) if (key.startsWith('GIT_')) delete plainEnv[key];

	const localSetting = key => {
		const result = spawnSync('git', ['config', '--local', '--get', `harness.${key}`], {
			cwd: root,
			env: plainEnv,
			encoding: 'utf8'
		});

		if (result.status === 1) return '';

		if (result.status !== 0) throw new Error('로컬 신원 설정 조회 실패');

		return result.stdout.trim();
	};

	const localName = ci ? '' : localSetting('identityName');
	const localEmail = ci ? '' : localSetting('identityEmail');

	const identity =
		plan.identity ?? (localName || localEmail ? { name: localName, email: localEmail } : null);

	if (identity && !ci) {
		const { name, email } = identity;

		const identityEnv = {
			...plainEnv,
			...Object.fromEntries(
				Object.entries(process.env).filter(([key]) => /^GIT_(AUTHOR|COMMITTER)_/.test(key))
			)
		};

		if (!name || !email) throw new Error('커밋 신원 name·email 필요');

		const read = (...args) => {
			const result = spawnSync('git', args, { cwd: root, env: identityEnv, encoding: 'utf8' });

			if (result.status !== 0) throw new Error('Git 커밋 신원 조회 실패');

			return result.stdout.trim();
		};

		if (
			read('config', 'user.name') !== name ||
			read('config', 'user.email') !== email ||
			!read('var', 'GIT_AUTHOR_IDENT').startsWith(`${name} <${email}> `) ||
			!read('var', 'GIT_COMMITTER_IDENT').startsWith(`${name} <${email}> `)
		)
			throw new Error(`커밋 신원 불일치: ${name} <${email}> 필요`);
	}

	let temp;
	let head;
	const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };

	try {
		if (ci && !plan.hub) {
			if (!base || !/^[a-f0-9]{40}$/.test(base))
				throw new Error('CI 검사에 검증할 base SHA(40자리) 필요');

			temp = mkdtempSync(join(tmpdir(), 'harness-check-index-'));

			const cleanEnv = { ...env };

			for (const key of Object.keys(cleanEnv)) if (key.startsWith('GIT_')) delete cleanEnv[key];

			const readGit = (...args) => {
				const result = spawnSync('git', args, { cwd: root, env: cleanEnv, encoding: 'utf8' });

				if (result.status !== 0) throw new Error('CI Git 기준 조회 실패');

				return result.stdout.trim();
			};

			head = readGit('rev-parse', 'HEAD');

			const objects = readGit('rev-parse', '--path-format=absolute', '--git-path', 'objects');

			execute(['git', 'init', '-q', join(temp, 'repo')], root, cleanEnv);
			// --cached 검사는 HEAD와 비교하므로 임시 HEAD도 PR 기준으로 격리
			for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];

			Object.assign(env, {
				GIT_DIR: join(temp, 'repo/.git'),
				GIT_WORK_TREE: root,
				GIT_INDEX_FILE: join(temp, 'index'),
				GIT_ALTERNATE_OBJECT_DIRECTORIES: objects
			});
			execute(['git', 'update-ref', '--no-deref', 'HEAD', base], root, env);
			execute(['git', 'read-tree', base], root, env);
			execute(['git', 'add', '-A'], root, env);
		}

		for (const [index, task] of plan.tasks.entries())
			execute(task, root, plan.stagedTasks?.has(index) ? env : plainEnv);

		// CI에서 포매터가 고친 상태를 성공으로 오인하지 않도록 작업 트리 변경도 차단
		if (ci && !plan.hub) {
			execute(['git', 'add', '-A'], root, env);
			execute(['git', 'diff', '--cached', '--exit-code', head, '--'], root, env);
		}
	} finally {
		if (temp) rmSync(temp, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const args = process.argv.slice(2);

		runChecks(resolve(args.includes('--root') ? args[args.indexOf('--root') + 1] : process.cwd()), {
			ci: args.includes('--ci'),
			base: process.env.HARNESS_BASE_SHA
		});
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
