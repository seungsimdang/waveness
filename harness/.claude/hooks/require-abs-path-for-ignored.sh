#!/bin/sh
# PreToolUse(위임) 훅: 위임 지시문이 git 무시 대상 파일을 저장소 상대 경로로만 가리키면 차단
# 격리 worktree는 git 추적 파일만 받으므로 무시 대상 파일은 메인 체크아웃 절대경로로 넘겨야 위임받은 쪽이 읽을 수 있음
# 판정: tool_input의 모든 문자열 값에서 상대 경로를 뽑아, 메인에 실제로 있고 git이 무시하는 파일인데 같은 파일의 절대경로가 지시문에 없으면 차단
# Claude 경로(.claude/hooks)는 isolation이 worktree인 스폰만 검사함, 격리 없는 스폰은 메인에서 실행돼 상대 경로로도 읽힘
# Codex·Antigravity 경로(.codex/hooks, Antigravity 어댑터도 이 사본을 먼저 찾음)는 격리 필드가 없어 모든 위임을 검사함
# 경로는 ASCII 문자만 인식함, 한글 조사가 붙은 경로(예: a/b.pdf를)도 조사 앞에서 끊어 판정
# node_modules 아래 경로는 격리 worktree도 의존성 설치로 갖게 되므로 검사하지 않음
# 무시 대상이라도 아직 없는 파일(생성 예정 경로)은 통과

input=$(cat)

case "$0" in
	*/.codex/hooks/*) always=1 ;;
	*) always=0 ;;
esac

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0

printf '%s' "$input" | ROOT="$root" ALWAYS="$always" python3 -c '
import json, os, re, subprocess, sys

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

tool_input = data.get("tool_input") or {}

if os.environ["ALWAYS"] != "1" and tool_input.get("isolation") != "worktree":
    sys.exit(0)

def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from strings(v)

text = "\n".join(strings(tool_input))
root = os.path.realpath(os.environ["ROOT"])
tokens = [t.rstrip(".,:;") for t in re.findall(r"[\w@~./-]+", text, re.ASCII) if "/" in t]
absolute = {os.path.realpath(t) for t in tokens if t.startswith("/")}

missing = []
for token in tokens:
    rel = token.removeprefix("./")
    if not rel or rel.startswith(("/", "../", "node_modules/")):
        continue
    full = os.path.realpath(os.path.join(root, rel))
    if not full.startswith(root + os.sep) or not os.path.isfile(full) or full in absolute:
        continue
    ignored = subprocess.run(["git", "-C", root, "check-ignore", "-q", "--", rel]).returncode == 0
    if ignored and rel not in missing:
        missing.append(rel)

if missing:
    sys.stderr.write(
        "차단: 위임 지시문이 git 무시 대상 파일을 상대 경로로만 가리킵니다. 격리 worktree에는 이 파일이 없습니다.\n"
        + "".join("- " + p + " -> " + os.path.join(root, p) + "\n" for p in missing)
        + "메인 체크아웃 절대경로와 읽기 전용 허용을 지시문에 함께 적으세요.\n"
    )
    sys.exit(2)
'
