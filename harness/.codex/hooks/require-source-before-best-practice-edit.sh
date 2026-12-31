#!/bin/sh
# PreToolUse(Edit|Write|NotebookEdit, 파일 쓰는 Bash) 훅(차단): best practice 판단을 맡긴 턴에서 문서 조회 전에 파일을 고치는 것을 막음
# Stop 훅(차단): best practice 질문에 원문을 열지 않았거나 연 원문의 링크 없이 답하고 턴을 끝내는 것을 막음
# PreToolUse는 조회 도구 호출 여부만 판정함
# 질문 응답 여부는 require-answer-before-edit.sh, 응답의 근거는 block-unverified-claims.sh, 답 형식 안내는 require-single-best-practice.sh가 맡음
# 조회 여부와 링크 유무는 판단이 필요 없는 사실이라 규칙으로만 판정함
# Stop은 검색 요약을 원문으로 인정하지 않고, 질문 이후 성공한 원문 조회의 호스트와 답변 링크의 호스트를 대조함
# 원문 조회를 시도했고 마지막 응답이 확인할 수 없다고 밝히면 링크 없이 통과함
# 지시문·훅 이야기와 질문은 패턴으로 구분되지 않아, Stop은 차단 직전에만 .harness/judge_command.py 판정기로 질문인지 확인함
# 판정 실패·타임아웃은 통과시키고, stop_hook_active이거나 같은 질문으로 이미 막은 기록이 있으면 다시 막지 않음
# 결론을 먼저 공유했는지와 출처가 결론을 뒷받침하는지는 판정 범위 밖임
# Claude transcript, Codex JSONL, Antigravity transcript(USER_INPUT·PLANNER_RESPONSE)를 모두 읽고, 입력이나 transcript를 해석할 수 없으면 통과

[ -n "${HARNESS_STOP_JUDGE:-}" ] && exit 0

input=$(cat)

printf '%s' "$input" | HOOK_SCRIPT="$0" python3 -c '
import json, os, re, subprocess, sys, tempfile

KEYWORD = re.compile(r"best[ _-]?practice|베스트[ ]?프랙티스", re.I)
DELEGATE = re.compile(r"판단|처리|적용|알아서")
LOOKUP = re.compile(
    r"^(WebSearch|WebFetch|web_search|search_web)$|^mcp__context7__|^mcp__.*(search_docs|get_doc|query-docs|search_vercel_documentation)$"
)
QUESTION = re.compile(r"\?|뭐|뭔|무엇|어떤|어떻게|알려|(?:임|인가|인가요|나요|까|냐|니|야|맞음|맞아|맞지)[\s.~!]*$", re.M)
REMOTE = re.compile(r"https?://(?:www\.)?(?!localhost|127\.|0\.0\.0\.0)([\w-]+(?:\.[\w-]+)+)")
OPEN_DOC = re.compile(r"^(WebFetch|web-fetch|read_url_content|open_page)$|^mcp__.*(query-docs|get_doc|search_vercel_documentation)$")
OPEN_PAGE = re.compile(r"(browser_navigate|navigate_page|new_page)$")
SHELL = re.compile(r"^(Bash|exec|exec_command|shell|run_command)$")
BLOCKED = "best practice 질문은 원문을 확인한 뒤 답해야 합니다."
JUDGE_TIMEOUT_SECONDS = 60
BASH_WRITE = re.compile(
    r"\bsed\s+(-\w+\s+)*-i|\btee\b|(^|[\s;&|(])(cp|mv|rm|mkdir|touch)\s"
    r"|open\([^)]*[\"\x27][wa]|\.(write|write_text|write_bytes)\s*\(|writeFileSync|\bgit\s+(commit|apply|checkout|restore|reset|stash|add|rm|mv)\b"
)
REDIRECT = re.compile(r"[\x27][^\x27]*[\x27]|\"(?:\\.|[^\"\\])*\"|\\.|(?P<output>(?<![<>])>>?\s*(?![>&\s]|/dev/null(?:[\s;&|)]|$))\S)")

try:
    data = json.load(sys.stdin)
except Exception:
    # 입력을 해석할 수 없으면 판정 근거가 없어 통과
    sys.exit(0)

stop = data.get("hook_event_name") == "Stop"
if data.get("hook_event_name") not in ("PreToolUse", "Stop") or data.get("stop_hook_active"):
    sys.exit(0)
if data.get("tool_name") == "Bash":
    command = str((data.get("tool_input") or {}).get("command") or "")
    if not BASH_WRITE.search(command) and not any(m.group("output") for m in REDIRECT.finditer(command)):
        sys.exit(0)

try:
    with open(data.get("transcript_path") or "", encoding="utf-8") as transcript:
        entries = [json.loads(line) for line in transcript if line.strip()]
except Exception:
    sys.exit(0)

def strip_quoted(text):
    # 붙여 넣은 내용, subagent 보고, 작업 알림은 사용자가 직접 쓴 지시가 아니라서 제외
    for tag in ("agent-message", "task-notification", "pasted_content", "user_shell_command"):
        text = re.sub(r"<" + tag + r"\b.*?(</" + tag + r"[^>]*>|\Z)", "", text, flags=re.S)
    return text

def texts(content, kinds):
    if isinstance(content, str):
        return content
    return "\n".join(c.get("text", "") for c in content or [] if isinstance(c, dict) and c.get("type") in kinds)

def opens(name, args):
    # ponytail: 셸은 원격 주소와 내려받기·스크립트 명령이 함께 있으면 원문 조회로 봄, 오탐이 잦으면 명령 구문 분석으로 바꿈
    if OPEN_DOC.search(name):
        return True
    if OPEN_PAGE.search(name):
        return bool(REMOTE.search(args))
    return bool(SHELL.search(name) and (
        re.search(r"web__run\(.*\b(open|click)\b", args)
        or REMOTE.search(args) and re.search(r"\b(curl|wget|python3?|node)\b", args)
    ))

def tool_event(name, args, call_id=None):
    raw = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False)
    return ("tool", raw, bool(LOOKUP.search(name)) or name == "web-fetch", (call_id,) if opens(name, raw) else None)

# 각 항목을 (종류, 텍스트, 조회 도구 호출 여부, 원문 조회면 호출 id 묶음)으로 정규화함
# results는 호출 id별 성공 결과이고, id를 남기지 않는 런타임의 조회는 성공으로 봄
events = []
results = {}
for entry in entries:
    if not isinstance(entry, dict):
        continue
    payload = entry.get("payload") or {}
    if payload:
        # Codex JSONL
        if payload.get("role") == "user":
            text = texts(payload.get("content"), ("input_text", "text"))
            if text and not text.lstrip().startswith(("<hook_prompt", "<codex_internal_context")):
                events.append(("turn", text, False, None))
        elif payload.get("role") == "assistant":
            events.append(("reply", texts(payload.get("content"), ("output_text", "text")), False, None))
        elif payload.get("type") == "web_search_call":
            action = payload.get("action") or {}
            events.append(tool_event("open_page" if action.get("type") == "open_page" else "web_search", action))
        elif payload.get("type") in ("function_call", "custom_tool_call"):
            events.append(tool_event(str(payload.get("name") or ""), payload.get("arguments") or payload.get("input") or "", payload.get("call_id")))
        elif payload.get("type") in ("function_call_output", "custom_tool_call_output"):
            results[payload.get("call_id")] = json.dumps(payload.get("output") or "", ensure_ascii=False)
        continue
    if entry.get("type") == "USER_INPUT" and isinstance(entry.get("content"), str):
        # Antigravity transcript: 요청 본문만 쓰고 메타데이터 블록은 제외
        match = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", entry["content"], re.S)
        events.append(("turn", match.group(1) if match else entry["content"], False, None))
        continue
    if entry.get("type") == "PLANNER_RESPONSE":
        events.append(("reply", str(entry.get("content") or ""), False, None))
        for call in entry.get("tool_calls") or []:
            if isinstance(call, dict):
                events.append(tool_event(str(call.get("name") or ""), call.get("args") or {}))
        continue
    content = (entry.get("message") or {}).get("content")
    attachment = entry.get("attachment") or {}
    if entry.get("type") == "user" and entry.get("isMeta"):
        if BLOCKED in texts(content, ("text",)):
            events.append(("blocked", None, False, None))
    elif entry.get("type") == "user":
        found = [c for c in content if isinstance(c, dict) and c.get("type") == "tool_result"] if isinstance(content, list) else []
        for c in found:
            results[c.get("tool_use_id")] = "" if c.get("is_error") else json.dumps(c.get("content") or "", ensure_ascii=False)
        text = texts(content, ("text",))
        if text and not found:
            # 작업 알림과 에이전트 보고는 Stop에서 사용자 턴을 새로 열지 않음
            automatic = (entry.get("origin") or {}).get("kind") in ("peer", "task-notification") or not strip_quoted(text).strip()
            events.append(("notice" if stop and automatic else "turn", text, False, None))
        answers = entry.get("toolUseResult")
        if stop and isinstance(answers, dict) and isinstance(answers.get("answers"), dict):
            # 질문 창 직접 입력도 사용자 질문일 수 있음
            events.append(("queued", "\n".join(map(str, answers["answers"].values())), False, None))
    elif attachment.get("type") == "queued_command" and attachment.get("prompt"):
        # 작업 중에 보낸 사용자 메시지는 턴을 새로 열지 않고 같은 턴에 이어짐
        # 이미지가 붙은 메시지의 prompt는 블록 목록이라 글만 꺼냄
        events.append(("queued", texts(attachment["prompt"], ("text",)), False, None))
    elif entry.get("type") == "assistant" and isinstance(content, list):
        for c in content:
            if isinstance(c, dict) and c.get("type") == "text":
                events.append(("reply", c.get("text", ""), False, None))
            if not isinstance(c, dict) or c.get("type") != "tool_use":
                continue
            name = str(c.get("name") or "")
            if name in ("Agent", "Task"):
                name = str((c.get("input") or {}).get("subagent_type") or "")
            events.append(tool_event(name, c.get("input") or {}, c.get("id")))

start = max((i for i, (kind, *_) in enumerate(events) if kind == "turn"), default=None)
if start is None:
    sys.exit(0)

if stop:
    asked = [(i, strip_quoted(text)) for i, (kind, text, *_) in enumerate(events) if i >= start and kind in ("turn", "queued")]
    asked = [(i, body) for i, body in asked if KEYWORD.search(body) and QUESTION.search(body)]
    if not asked:
        sys.exit(0)
    last = data.get("last_assistant_message") or ""
    # 한 턴에 온 질문마다 그 질문 이후의 조회와 링크를 따로 대조함
    unmet = []
    for position, body in asked:
        later = events[position + 1:]
        tried = [(raw, call[0]) for _, raw, _, call in later if call]
        opened = [(raw, results.get(call_id, "")) for raw, call_id in tried if call_id is None or results.get(call_id, "\"\"") not in ("", "\"\"")]
        # 입력에 주소가 없는 문서 도구는 결과에 적힌 출처 주소를 씀
        sources = {host for raw, result in opened for host in REMOTE.findall(raw) or REMOTE.findall(result)}
        # 알림으로 이어진 턴에서 다시 판정하지 않도록 질문 이후의 모든 응답에서 링크를 찾음
        linked = set(REMOTE.findall("\n".join([text for kind, text, *_ in later if kind == "reply"] + [last])))
        if not (sources & linked or (tried and "확인할 수 없" in last) or any(kind == "blocked" for kind, *_ in later)):
            unmet.append((body[-3000:], opened))
    if not unmet:
        sys.exit(0)
    question = "\n---\n".join(body for body, _ in unmet)

    prompt = f"""[사용자 메시지]를 문장마다 따로 보고, best practice가 무엇인지 또는 무엇이 best practice에 맞는지 묻는 문장이 하나라도 있는지 판정해 JSON 한 줄만 출력한다.
true: "이게 best practice임?", "best practice에 부합해?", "best practice가 뭐야"처럼 기준이나 부합 여부를 묻는 문장이 있음. "탭 순서는 뭐가 best practice야? 보고 고쳐"처럼 바로 뒤에 조사나 수정을 시켜도, 다른 지시와 섞여 있어도 true.
false: 그런 문장이 없음. "best practice대로 해", "best practice 찾아보고 적용해", "best practice대로 고쳐줄래?"처럼 best practice를 작업 기준으로만 쓴 요청, "이 버튼 왜 이럼? best practice대로 수정해"처럼 물음표가 다른 내용을 묻는 메시지, best practice를 찾아봤는지 응답자의 행동을 묻는 질문, best practice라는 말이 나오는 훅·규칙·메모리를 만들거나 설명하라는 요청, 이전 답변 인용, best practice와 관계없는 질문.
출력: {{"ask": true 또는 false}}

[사용자 메시지]
{question}
"""
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(os.environ["HOOK_SCRIPT"])), "../../.harness"))
    try:
        from judge_command import judge_command, runtime
        with tempfile.TemporaryDirectory() as workdir:
            output = os.path.join(workdir, "verdict.txt")
            command, stdin = judge_command(runtime(os.environ["HOOK_SCRIPT"]), prompt, output)
            result = subprocess.run(command, input=stdin, capture_output=True, text=True, timeout=JUDGE_TIMEOUT_SECONDS, cwd=workdir, env={**os.environ, "HARNESS_STOP_JUDGE": "1"})
            verdict = open(output, encoding="utf-8").read() if os.path.exists(output) else result.stdout
        ask = json.loads(re.search(r"\{.*?\}", verdict, re.S).group(0)).get("ask")
    except Exception:
        # 판정기 호출이나 응답 해석이 실패하면 작업을 막지 않고 통과
        ask = False
    if ask is True:
        problem = "원문은 열었지만 답변에 그 원문의 링크가 없습니다." if unmet[-1][1] else "질문 이후 원문을 연 기록이 없습니다. 검색 결과 요약은 원문이 아닙니다."
        print(json.dumps({"decision": "block", "reason": BLOCKED + " " + problem
            + " 공식 문서나 실제 제품 화면을 열어 읽고, 판정과 그 원문의 전체 URL을 함께 적어 다시 답하세요."
            + " 원문에서 기준을 찾지 못했으면 확인할 수 없습니다.로 답하고 찾아본 곳을 적으세요."}, ensure_ascii=False))
    sys.exit(0)

delegated = None
for index in range(start, len(events)):
    kind, text, *_ = events[index]
    if kind in ("turn", "queued"):
        body = strip_quoted(text)
        if KEYWORD.search(body) and DELEGATE.search(body):
            delegated = index
            break
if delegated is None:
    sys.exit(0)
if any(looked for kind, _, looked, _ in events[delegated + 1:] if kind == "tool"):
    sys.exit(0)

print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "이번 턴에 best practice 판단을 맡긴 사용자 메시지가 있는데 아직 문서 조회가 없습니다."
    + " 공식 문서나 검색으로 출처를 먼저 확인하고, 결론과 근거를 응답에 공유한 뒤 수정하세요. 저장소 관례나 직관은 근거로 쓰지 않습니다.",
}}, ensure_ascii=False))
'

exit 0
