#!/bin/sh
# PreToolUse(Claude Agent, Codex spawn_agent, Antigravity swarm) 훅: 구현 작업자를 질문 창 승인 없이 여러 명 나눠 스폰하는 것을 차단
# 대상: frontend-developer·backend-developer·bug-fixer 역할이거나 isolation이 worktree인 스폰, 문서만 쓰는 project-manager·designer와 subagent 자신의 호출은 제외
# 지시문(문자열 입력 전체)에 `작업자 수: N` 줄이 없으면 차단
# 마지막 실제 사용자 메시지 이후 스폰해 아직 끝나지 않은 구현 작업자 수 + 1이 N보다 크면 차단
# 끝난 작업자는 Claude의 작업 완료 알림이나 완료 상태 결과로만 판정하고, Codex·Antigravity는 완료를 판정하지 않아 구간 안 스폰을 모두 셈
# N이 2 이상이면 같은 구간에 답이 있는 질문 창이 있어야 하고, 그 질문(Claude는 제목 포함)에 작업자·병렬·레인 중 하나와 숫자 N이 있어야 함
# 그 답이 거절(멈·한 명·하지 않·아니)이면 차단
# 훅에 막혀 오류로 끝난 스폰 호출은 세지 않음(Claude tool_result is_error, Codex 차단 출력, Antigravity 차단 결과 항목)
# 분할이 좋은 판단인지, 형식만 맞춘 질문인지는 판정하지 못함, SendMessage로 기존 작업자를 다시 깨우는 것은 세지 않음
# 트랜스크립트를 읽을 수 없으면 이미 스폰한 수 0, 질문 창 없음으로 봄
# Claude와 Codex가 같은 본문을 쓰고, Antigravity 어댑터는 .codex 사본을 HARNESS_RUNTIME=antigravity로 실행함

input=$(cat)

case "$0" in
	*/.codex/hooks/*) runtime=codex ;;
	*) runtime=claude ;;
esac
[ "${HARNESS_RUNTIME:-}" = antigravity ] && runtime=antigravity

printf '%s' "$input" | RUNTIME="$runtime" python3 -c '
import json, os, re, sys

IMPLEMENTERS = {"frontend-developer", "backend-developer", "bug-fixer"}
WRITERS = {"project-manager", "designer"}
DONE = re.compile(r"\s*<task-notification>.*?<tool-use-id>([^<]+)</tool-use-id>", re.S)
REJECT = re.compile(r"멈|한 명|하지 않|아니")
TOPIC = re.compile(r"작업자|병렬|레인")

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

if data.get("agent_id"):
    sys.exit(0)

runtime = os.environ["RUNTIME"]


def strings(value):
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for v in value.values() for s in strings(v)]
    if isinstance(value, list):
        return [s for v in value for s in strings(v)]
    return []


def implementer(args):
    if not isinstance(args, dict):
        return False
    if runtime == "antigravity" and args.get("action") != "add":
        return False
    role = args.get("subagent_type") or args.get("agent_type") or args.get("name") or ""
    return role in IMPLEMENTERS or (args.get("isolation") == "worktree" and role not in WRITERS)


tool_input = data.get("tool_input") or {}
if not implementer(tool_input):
    sys.exit(0)

declared = re.search(r"^\W*작업자 수\s*:\s*(\d+)", "\n".join(strings(tool_input)), re.M)
if not declared:
    sys.stderr.write(
        "차단: 구현 작업자 스폰 지시문에 `작업자 수: N` 줄이 없습니다.\n"
        "동시에 실행할 구현 작업자 수를 적으세요. 2명 이상이면 이유·레인별 파일 범위·의존·예상 사용량을 본문에 적고 질문 창 승인을 먼저 받으세요.\n"
    )
    sys.exit(2)
limit = int(declared.group(1))

# (구간 안 구현 스폰 입력 목록, 각 스폰의 호출 키, 구간 안 질문 창 [(질문 글, 답 글)])
spawns, keys, asked = [], [], []
# 훅에 막혔거나 작업이 끝난 호출 키, Antigravity 직전 응답의 호출별 키 대기열(결과 항목이 호출 순서대로 하나씩 짝을 이룸)
inactive, queue, serial = set(), [], 0


def reset():
    spawns.clear()
    keys.clear()
    asked.clear()


try:
    lines = open(data.get("transcript_path") or "", encoding="utf-8").read().splitlines()
except Exception:
    lines = []

pending = {}
for line in lines:
    try:
        entry = json.loads(line)
    except Exception:
        continue
    if not isinstance(entry, dict):
        continue
    if runtime == "claude":
        content = (entry.get("message") or {}).get("content")
        for notice in (entry.get("content"), (entry.get("attachment") or {}).get("prompt"), content):
            done = DONE.match(notice) if isinstance(notice, str) else None
            if done:
                inactive.add(done.group(1))
        if entry.get("isMeta"):
            continue
        if entry.get("type") == "user":
            result = entry.get("toolUseResult")
            finished = isinstance(result, dict) and result.get("status") == "completed"
            for part in content if isinstance(content, list) else []:
                if isinstance(part, dict) and part.get("type") == "tool_result" and (part.get("is_error") or finished) and part.get("tool_use_id"):
                    inactive.add(part.get("tool_use_id"))
            if isinstance(content, str) or any(isinstance(p, dict) and p.get("type") == "text" for p in content or []):
                text = content if isinstance(content, str) else "".join(p.get("text", "") for p in content if isinstance(p, dict))
                if not text.lstrip().startswith(("<task-notification>", "<system-reminder>", "<agent-message", "[Request interrupted")):
                    reset()
                continue
            if isinstance(result, dict) and isinstance(result.get("answers"), dict):
                question = " ".join(q.get("header", "") + " " + q.get("question", "") + " " + " ".join(o.get("label", "") + " " + o.get("description", "") for o in q.get("options") or []) for q in result.get("questions") or [])
                asked.append((question, " ".join(str(a) for a in result["answers"].values())))
        elif entry.get("type") == "assistant":
            for part in content or []:
                if isinstance(part, dict) and part.get("type") == "tool_use" and part.get("name") == "Agent" and part.get("id") != data.get("tool_use_id") and implementer(part.get("input")):
                    spawns.append(part.get("input"))
                    keys.append(part.get("id"))
    elif runtime == "codex":
        payload = entry.get("payload") or {}
        if payload.get("type") == "function_call":
            try:
                args = json.loads(payload.get("arguments") or "{}")
            except Exception:
                args = {}
            if payload.get("name") == "spawn_agent" and implementer(args):
                spawns.append(args)
                keys.append(payload.get("call_id"))
            elif payload.get("name") == "request_user_input_async":
                pending[payload.get("call_id")] = " ".join(strings(args))
        elif payload.get("type") == "function_call_output":
            output = payload.get("output")
            if isinstance(output, str) and output.startswith("Tool call blocked by PreToolUse hook:") and payload.get("call_id"):
                inactive.add(payload.get("call_id"))
        elif payload.get("type") == "message" and payload.get("role") == "user":
            text = "\n".join(c.get("text", "") for c in payload.get("content") or [] if isinstance(c, dict))
            if text.lstrip().startswith(("<hook_prompt", "<codex_internal_context")):
                continue
            marker = text.find("<send_user_message_question_reply>")
            if marker < 0:
                reset()
                continue
            start = text.find("[", marker)
            try:
                replies = json.JSONDecoder().raw_decode(text[start:])[0] if start >= 0 else []
            except Exception:
                replies = []
            for reply in replies:
                try:
                    call_id = json.loads(reply.get("questionItemId") or "[]")[1]
                except Exception:
                    call_id = None
                asked.append((pending.get(call_id, ""), str(reply.get("answer") or "")))
    else:
        kind = entry.get("type")
        if kind == "USER_INPUT":
            reset()
            queue.clear()
        elif kind == "PLANNER_RESPONSE":
            queue.clear()
            for call in entry.get("tool_calls") or []:
                name = str((call or {}).get("name") or "")
                args = (call or {}).get("args") or {}
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except Exception:
                        args = {}
                key = None
                if name.split(":")[-1].split(".")[-1] == "swarm" and implementer(args):
                    serial += 1
                    key = ("swarm", serial)
                    spawns.append(args)
                    keys.append(key)
                elif name.split(":")[-1].split(".")[-1] == "ask_question":
                    pending["last"] = " ".join(strings(args))
                queue.append(key)
        else:
            key = queue.pop(0) if queue else None
            if key and entry.get("status") == "ERROR" and "denied by pre-tool hook" in str(entry.get("error") or ""):
                inactive.add(key)
        if kind == "GENERIC" and "last" in pending:
            answers = re.findall(r"^A\d+: (.*)$", str(entry.get("content") or ""), re.M)
            if answers:
                asked.append((pending.pop("last"), " ".join(answers)))

spawns = [spawn for spawn, key in zip(spawns, keys) if key is None or key not in inactive]

# Codex·Antigravity는 호출 id가 입력에 없어, 트랜스크립트에 이미 기록된 현재 호출을 같은 입력 한 건으로 빼고 셈
if runtime != "claude" and tool_input in spawns:
    spawns.remove(tool_input)

if len(spawns) + 1 > limit:
    sys.stderr.write(
        "차단: 이번 스폰까지 구현 작업자가 " + str(len(spawns) + 1) + "명인데 `작업자 수: " + str(limit) + "`로 선언했습니다.\n"
        "여러 명으로 나누려면 이유·레인별 파일 범위·의존·예상 사용량을 본문에 적고 질문 창으로 승인받은 뒤 그 인원을 선언하세요.\n"
    )
    sys.exit(2)

if limit >= 2:
    number = re.compile(r"(?<!\d)" + str(limit) + r"(?!\d)")
    approved = [answer for question, answer in asked if TOPIC.search(question) and number.search(question) and answer.strip()]
    if not approved or REJECT.search(approved[-1]):
        sys.stderr.write(
            "차단: 구현 작업자 " + str(limit) + "명 병렬 스폰에 질문 창 승인이 없습니다.\n"
            "이번 사용자 메시지 구간에서 작업자·병렬·레인과 인원 " + str(limit) + "을 담은 질문 창을 열어 승인받으세요. 대화 텍스트의 짧은 답은 승인으로 보지 않습니다.\n"
        )
        sys.exit(2)
'
