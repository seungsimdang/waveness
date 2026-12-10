// 성공한 편집 도구가 지정한 파일만 수정하며 Git 인덱스에는 접근하지 않는다.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBuffer } from './biome-check.mjs';
import { fixFiles } from './check-tailwind-lint.mjs';

export function editedFiles(input) {
	if (input.toolCall) {
		const name = input.toolCall.name?.split('.').at(-1);
		const file = input.toolCall.args?.Path ?? input.toolCall.args?.file_path;

		return ['edit_file', 'write_file'].includes(name) && file ? [file] : [];
	}

	const args = input.tool_input ?? {};
	const tool = input.tool_name?.split('.').at(-1);

	if (tool === 'apply_patch') {
		const patch =
			typeof args === 'string' ? args : (args.command ?? args.patch ?? args.input ?? '');

		return [
			...new Set(
				[...patch.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)].map(
					match => match[1]
				)
			)
		];
	}

	return ['Edit', 'Write', 'MultiEdit'].includes(tool) && args.file_path ? [args.file_path] : [];
}

const failed = input =>
	Boolean(input.error) ||
	input.tool_response?.error ||
	input.tool_response?.isError ||
	input.tool_response?.success === false;

function formatWithOxfmt(root, local, text) {
	const oxfmt = resolve(root, 'node_modules/.bin/oxfmt');

	const options = {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		timeout: 10_000
	};

	const scope = spawnSync(oxfmt, ['--check', '--no-error-on-unmatched-pattern', local], options);

	if (scope.error) throw scope.error;

	if (scope.status === 0) return text;

	const formatted = spawnSync(oxfmt, [`--stdin-filepath=${local}`], { ...options, input: text });

	if (formatted.error) throw formatted.error;

	if (formatted.status !== 0)
		throw new Error((formatted.stderr || formatted.stdout || 'oxfmt 포맷 실패').trim());

	return formatted.stdout;
}

export function autoFormat(input) {
	if (failed(input)) return;

	const root = realpathSync(input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
	const hasBiome = existsSync(resolve(root, 'node_modules/.bin/biome'));
	const hasOxfmt = !hasBiome && existsSync(resolve(root, 'node_modules/.bin/oxfmt'));

	if (!hasBiome && !hasOxfmt) return;

	const changed = [];

	for (const file of editedFiles(input)) {
		if (!/\.[cm]?[jt]sx?$/.test(file) || !existsSync(resolve(root, file))) continue;

		const path = realpathSync(resolve(root, file));
		const local = relative(root, path);

		// 스크래치패드 등 프로젝트 밖 파일은 포맷 대상이 아니라 실패 알림 없이 건너뜀
		if (local === '..' || local.startsWith('../') || isAbsolute(local)) continue;

		const before = readFileSync(path, 'utf8');
		const after = hasBiome ? formatBuffer(root, path, before) : formatWithOxfmt(root, local, before);

		if (readFileSync(path, 'utf8') !== before)
			throw new Error(`동시에 변경된 파일은 덮어쓰지 않습니다: ${file}`);

		if (after !== before) {
			writeFileSync(path, after);
			changed.push(local);
		}
	}

	return changed;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const input = JSON.parse(readFileSync(0, 'utf8'));

		// 클래스가 짧아지면 줄바꿈 결과가 달라지므로 포맷보다 먼저 수정
		const fixed = failed(input)
			? []
			: await fixFiles(
					realpathSync(input.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd()),
					editedFiles(input)
				);

		const changed = [...new Set([...fixed, ...(autoFormat(input) ?? [])])];

		if (changed.length)
			console.log(
				JSON.stringify({
					hookSpecificOutput: {
						hookEventName: 'PostToolUse',
						additionalContext: `자동 수정 적용: ${changed.join(', ')}. 다음 편집 전 현재 파일을 다시 읽으세요. Git 스테이징은 변경하지 않았습니다.`
					}
				})
			);
	} catch (error) {
		console.error(`자동 수정 실패: ${error.message}`);
		process.exitCode = 1;
	}
}
