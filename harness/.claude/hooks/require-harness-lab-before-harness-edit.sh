#!/bin/sh
# PreToolUse(Edit|Write|NotebookEdit, 파일 쓰는 Bash) 훅(차단): 하네스 파일을 harness-lab 절차 없이 고치는 것을 막음
# 대상은 .harness/paths의 동기화 대상 경로(`!` 제외 줄 반영), worktree 안 경로도 저장소 기준 경로로 바꿔 판정
# 통과: 청사진 이후 승인된 작업 경로·변경 전 파일 해시·편집 내용 해시가 모두 일치함
# Bash는 쓰기 명령 패턴·리다이렉트·python 실행이 있을 때 .harness/bash_write_targets.py로 구한 쓰기 대상만 판정
# transcript를 읽지 못하면 하네스 편집을 차단하고 조회·진단은 허용

input=$(cat)

printf '%s' "$input" | HOOK_SCRIPT="$0" python3 -c '
import json, os, re, shlex, sys

BASH_WRITE = re.compile(
    r"\bsed\s+(-\w+\s+)*-i|\btee\b|(^|[\s;&|(])(cp|mv|rm|mkdir|touch)\s"
    r"|open\([^)]*[\"\x27][wa]|\b(?:f|fh|fp|out|handle|file)\.(?:write|write_text|write_bytes)\s*\(|writeFileSync|(^|[\s;&|(])(?:sh|bash|zsh)\s+-\w*c\b|(^|[\s;&|(])git\s+(apply|checkout|rm|mv)\b|(^|[\s;&|(])git\s+restore\b(?!(?=[^;&|\n]*(--staged\b|\s-S\b))(?![^;&|\n]*(--worktree\b|\s-W\b)))"
)
REDIRECT = re.compile(r"(^|[^0-9&>=\x2d])>>?\s*(?!&|/dev/null)[\w\"\x27./$~-]")

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

if data.get("hook_event_name") != "PreToolUse" or data.get("agent_id"):
    sys.exit(0)
# 승인 판정기 런타임 판별용(Codex는 이 .claude 사본을 등록함)
os.environ["HOOK_TRANSCRIPT"] = str(data.get("transcript_path") or "")

root = os.environ.get("CLAUDE_PROJECT_DIR") or data.get("cwd") or os.getcwd()

try:
    with open(os.path.join(root, ".harness/paths"), encoding="utf-8") as paths:
        rules = [line.strip() for line in paths if line.strip() and not line.startswith("#")]
except OSError:
    sys.exit(0)

include = [r for r in rules if not r.startswith("!")]
exclude = [r[1:] for r in rules if r.startswith("!")]
args = data.get("tool_input") or {}
cwd = os.path.abspath(os.path.join(data.get("cwd") or root, args.get("workdir") or "."))

def relative(path):
    path = os.path.relpath(os.path.realpath(os.path.join(cwd, path)), os.path.realpath(root))
    # worktree 안 파일은 저장소 기준 경로로 판정
    parts = path.split(os.sep)
    if parts[:2] == [".claude", "worktrees"] and len(parts) > 3:
        path = os.sep.join(parts[3:])
    return path

def hits(rule, path):
    return path.startswith(rule) if rule.endswith("/") else path == rule

def harness(path):
    return any(hits(r, path) for r in include) and not any(hits(r, path) for r in exclude)

tool = data.get("tool_name")

if tool == "apply_patch":
    targets = [relative(path) for path in re.findall(r"^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$", str(args.get("command") or ""), re.M)]
elif tool == "Bash":
    command = str(args.get("command") or "")
    # $(cat <<X ... X) 치환은 문자열 데이터라 판정 전에 자리표시로 바꿈
    command = re.sub(r"\$\(cat\s+<<-?\s*[\"\x27]?(\w+)[\"\x27]?\n.*?\n\s*\1\s*\n?\s*\)", "Q", command, flags=re.S)
    # 따옴표 안 >는 리다이렉트가 아니라 따옴표 문자열을 자리표시로 바꿔 판정, -c 뒤 문자열은 셸 코드라 그대로 둠
    unquoted = re.sub(r"(?<!-c )(\"[^\"]*\"|\x27[^\x27]*\x27)", "Q", command)
    search_clean = re.sub(r"(?:^|(?<=[;&|(\s]))(?:grep|egrep|rg)\b[^;&|\n]*", lambda m: re.sub(r"\"[^\"]*\"|\x27[^\x27]*\x27", "Q", m.group(0)), command)
    if not (BASH_WRITE.search(search_clean) or REDIRECT.search(unquoted) or re.search(r"\bpython3?\b", command)):
        sys.exit(0)
    moves = re.findall(r"(?:^|[;&|]\s*)cd\s+", unquoted)
    if moves:
        prefix = re.match(r"^\s*cd\s+((?:\x27[^\x27]*\x27|\"[^\"]*\"|[^\s;&|]+))\s*&&\s*", command)
        directory = shlex.split(prefix.group(1))[0] if len(moves) == 1 and prefix else ""
        if not os.path.isabs(directory) or re.search(r"[$`*?\[\]]", directory):
            sys.stderr.write("명령의 작업 폴더 이동을 확정할 수 없습니다. 절대 경로를 사용하세요.\n")
            sys.exit(2)
        cwd = os.path.realpath(directory)
    if re.search(r"(?:^|[\s;&|(])git\s+-C\s+", unquoted):
        sys.stderr.write("git -C가 포함된 쓰기 명령은 대상 저장소에서 직접 실행하세요.\n")
        sys.exit(2)
    # 쓰기 대상 분석이 불가능하면 보호 여부를 확정할 수 없어 차단함
    try:
        sys.path.insert(0, os.path.join(root, ".harness"))
        from bash_write_targets import bash_targets
        found = bash_targets(command)
        if found is not None:
            prefix = re.match(r"^\s*cd\s+((?:\x27[^\x27]*\x27|\"[^\"]*\"|[^\s;&|]+))\s*&&\s*", command)
            remainder = command[prefix.end():] if prefix else command
            if re.fullmatch(r"\s*cp(?:\s+[-\w./~]+)+\s*", remainder):
                if prefix:
                    directory = shlex.split(prefix.group(1))[0]
                    if os.path.isabs(directory) and not re.search(r"[$`*?\[\]]", directory):
                        cwd = os.path.realpath(directory)
                else:
                    cwd = os.path.abspath(os.path.join(data.get("cwd") or root, args.get("workdir") or "."))
        if found is None:
            sys.stderr.write("쓰기 대상을 확정할 수 없어 하네스 편집 여부를 확인할 수 없습니다. 대상 경로를 명시해 다시 실행하세요.\n")
            sys.exit(2)
    except Exception:
        sys.stderr.write("쓰기 대상 분석에 실패해 하네스 편집 여부를 확인할 수 없습니다.\n")
        sys.exit(2)
    targets = [relative(t) for t in found]
else:
    targets = [relative(str(args.get("file_path") or args.get("notebook_path") or ""))]

targets = [t for t in targets if t and harness(t)]
if not targets:
    sys.exit(0)

try:
    with open(data.get("transcript_path") or "", encoding="utf-8") as transcript:
        entries = [json.loads(line) for line in transcript if line.strip()]
except Exception:
    sys.stderr.write("청사진 승인 기록을 읽지 못해 하네스 편집을 차단합니다.\n")
    sys.exit(2)

sys.path.insert(0, os.path.join(root, ".harness"))
from harness_edit_approval import approved_change, edit_hash

if approved_change(entries, root, data, targets):
    sys.exit(0)

def current_hash(path):
    import hashlib
    full = os.path.join(root, path)
    return hashlib.sha256(open(full, "rb").read()).hexdigest() if os.path.isfile(full) else "absent"

# 청사진 해시가 어긋난 원인을 바로 대조하도록 이 편집에서 계산한 값을 함께 표시
sys.stderr.write(
    "하네스 파일(" + ", ".join(sorted(set(targets))) + ")을 harness-lab 절차 없이 고치려 함. "
    "harness-lab 청사진의 전체 경로·before_sha256·edit_sha256을 본문 <harness-plan> 블록이나 계획 파일 참조 <harness-plan-file path=\"절대경로\" sha256=\"파일 해시\"/>로 제시하고 그 청사진 이후 사용자 승인을 받아야 합니다. 계획 파일 참조는 편집 승인용이며, 사용자에게는 청사진 전문을 도구 호출 없는 응답 텍스트로 먼저 보여야 합니다.\n"
    "이번 편집 기준값: edit_sha256=" + edit_hash(data) + ", before_sha256=" + json.dumps({t: current_hash(t) for t in sorted(set(targets))}, ensure_ascii=False) + "\n"
)
sys.exit(2)
'
