#!/bin/sh
# PreToolUse(AskUserQuestion, Codex request_user_input_async, Antigravity ask_question) 훅(차단): harness-lab 흐름에서 사용자가 볼 수 있는 청사진 없이 적용·승인을 묻는 질문 창을 막음
# 대상: 최근 사용자 메시지 3개 안에 harness-lab 호출(Codex·Antigravity는 SKILL.md 읽기 또는 호출 키워드)이 있고 질문·선택지 문구에 승인·적용·청사진이 들어 있는 질문
# 화면에 보인 글: Codex에서는 실제 표시된 commentary 또는 final 청사진을 검사
# Claude·Antigravity의 메시지 묶음과 화면 표시 규칙은 아래 런타임 분기에서 따로 검사
# 통과: 화면에 보인 글에 내용이 있는 `<harness-plan>` 블록이 있거나, 해시가 맞는 계획 파일 참조 `<harness-plan-file>`의 변경 파일 경로가 모두 적혀 있음
# 계획 파일은 편집 승인용 JSON이라 참조만으로는 청사진을 보인 것으로 치지 않음
# Codex 승인 질문과 Stop에서 본문을 검사하고, 편집 승인을 요청하면 경로와 해시 형식도 검사
# subagent 호출과 transcript를 읽지 못한 경우는 차단하지 않음

input=$(cat)

printf '%s' "$input" | python3 -c '
import hashlib, json, os, re, sys
from pathlib import Path

REF = re.compile(r"<harness-plan-file\s+path=\"([^\"]+)\"\s+sha256=\"([0-9a-f]{64})\"\s*/>")
BLOCK = re.compile(r"<harness-plan>\s*\S[\s\S]*?</harness-plan>")
MARKERS = ("<hook_prompt", "<agent-message", "<task-notification>", "<system-reminder>", "<codex_internal_context")
HARNESS_SKILL_PATH = re.compile(r"(?:^|[\\/])harness-lab[\\/]SKILL\.md$")

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

event = data.get("hook_event_name")
if data.get("agent_id") or event not in ("PreToolUse", "Stop"):
    sys.exit(0)
if event == "Stop" and data.get("stop_hook_active"):
    sys.exit(0)

antigravity = os.environ.get("HARNESS_RUNTIME") == "antigravity"
if event == "PreToolUse":
    if data.get("tool_name") not in ("AskUserQuestion", "request_user_input_async"):
        sys.exit(0)
    if not re.search(r"승인|적용|청사진", json.dumps(data.get("tool_input") or {}, ensure_ascii=False)):
        sys.exit(0)

try:
    with open(data.get("transcript_path") or "", encoding="utf-8") as transcript:
        entries = [entry for entry in (json.loads(line) for line in transcript if line.strip()) if isinstance(entry, dict) and not entry.get("isMeta")]
except Exception:
    sys.exit(0)

def parts_of(entry):
    content = (entry.get("message") or {}).get("content")
    return [{"type": "text", "text": content}] if isinstance(content, str) else [part for part in content or [] if isinstance(part, dict)]

def payload_text(payload):
    content = payload.get("content")
    if isinstance(content, str):
        return content
    return "\n".join(part.get("text", "") for part in content or [] if isinstance(part, dict) and part.get("type") in ("text", "input_text", "output_text"))

def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)

def is_agy_skill_read(entry):
    if entry.get("type") != "PLANNER_RESPONSE":
        return False
    for call in entry.get("tool_calls") or []:
        if not isinstance(call, dict):
            continue
        name = str(call.get("name") or "")
        if not (name in ("read_file", "view_file") or name.endswith((":read_file", ".read_file", ":view_file", ".view_file"))):
            continue
        args = call.get("args") or {}
        for key in ("Path", "path", "AbsolutePath", "file_path"):
            if HARNESS_SKILL_PATH.search(str(args.get(key) or "")):
                return True
    return False

def codex_blueprint_gaps(text):
    text = re.sub(r"(?m)^\*\*([^*\n]+)\*\*:?\s*([^\n]*)$", r"## \1\n\2", text)
    headings = re.split(r"(?m)^#{2,6}[ \t]+", text)[1:]
    sections = {}
    for heading in headings:
        label, _, body = heading.partition("\n")
        label = re.sub(r"^Phase [0-7][ \t]*[·.:-][ \t]*", "", label)
        sections[label.strip().rstrip(":")] = body.strip()
    required = ("하네스 7요소", "사람의 작업 절차", "산출물 계약과 완료 기준", "실행 모드", "Agent 역할표와 선정 이유", "Skill 목록", "Orchestrator 흐름", "테스트 프롬프트")
    missing = [label for label in required if not re.search(r"[가-힣A-Za-z0-9]", sections.get(label, ""))]
    for section, labels in (
        ("하네스 7요소", ("목표", "컨텍스트", "도구", "중간 산출물", "검증", "권한과 승인", "기록과 개선")),
        ("테스트 프롬프트", ("정상", "애매함", "실패 위험")),
    ):
        for label in labels:
            item = re.search(r"(?m)^[ \t]*(?:\|[ \t]*" + re.escape(label) + r"[ \t]*\||-[ \t]+" + re.escape(label) + r"[ \t]*[:·])([^\n]*)$", sections.get(section, ""))
            if not item and section == "테스트 프롬프트":
                item = re.search(re.escape(label) + r"[ \t]*[:·][ \t]*(.+?)(?=\s*(?:정상|애매함|실패 위험)[ \t]*[:·]|$)", sections.get(section, ""), re.S)
            if not item or not re.search(r"[가-힣A-Za-z0-9]", item[1]):
                missing.append(label)
    return missing

def plan_gaps(text):
    block = BLOCK.search(text)
    ref = REF.search(text)
    try:
        if block:
            plan = json.loads(block.group().removeprefix("<harness-plan>").removesuffix("</harness-plan>"))
        elif ref:
            path, digest = ref.groups()
            raw = Path(path).read_bytes()
            if hashlib.sha256(raw).hexdigest() != digest:
                return ["계획 파일 SHA-256"]
            plan = json.loads(raw)
        else:
            return ["편집 대상 경로", "before_sha256", "edit_sha256"]
    except (ValueError, OSError):
        return ["유효한 승인 계획 JSON"]
    if not isinstance(plan, dict):
        return ["유효한 승인 계획 JSON"]
    root = plan.get("root")
    gaps = []
    if plan.get("skill") != "harness-lab":
        gaps.append("harness-lab 계획")
    if not isinstance(root, str) or not os.path.isabs(root):
        gaps.append("저장소 절대 경로")
    changes = plan.get("changes")
    if not isinstance(changes, list) or not changes:
        return gaps + ["편집 대상 경로", "before_sha256", "edit_sha256"]
    for index, change in enumerate(changes, 1):
        if not isinstance(change, dict):
            gaps.append(f"편집 {index} 승인 정보")
            continue
        files = change.get("before_sha256")
        if not isinstance(files, dict) or not files:
            gaps.append(f"편집 {index} 대상 경로와 before_sha256")
        else:
            for path, before in files.items():
                if (
                    not path.strip() or "\x00" in path or ".." in Path(path).parts
                    or (os.path.isabs(path) and (not isinstance(root, str) or not Path(path).is_relative_to(root)))
                    or not isinstance(before, str) or not re.fullmatch(r"[0-9a-f]{64}|absent", before)
                ):
                    gaps.append(f"편집 {index} 대상 경로와 before_sha256")
                    break
        digest = change.get("edit_sha256")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            gaps.append(f"편집 {index} edit_sha256")
    return gaps

def approval_request(text):
    prose = re.sub(r"\x60{3}[\s\S]*?\x60{3}|^>.*$", "", text, flags=re.M)
    return bool(re.search(
        r"(?m)^[ \t]*(?:[*#-]+\s*)?(?:(?:이|위|해당|지금)\s+)?[^.!?\n]{0,35}"
        r"(?:승인(?:해\s*주|해\s*주시|하시겠|할까요|을\s*요청합니다)|적용할까요|구성해\s*드릴까요)[^\n]*",
        prose,
    ))

shown = list(strings(data.get("tool_input")))
is_agy = antigravity or any(entry.get("type") in ("USER_INPUT", "PLANNER_RESPONSE") for entry in entries)
is_codex = any(isinstance(entry.get("payload"), dict) and entry["payload"].get("type") in ("message", "function_call", "custom_tool_call") for entry in entries)

if event == "Stop":
    answer = data.get("last_assistant_message") or ""
    latest = next((payload_text(entry["payload"]) for entry in reversed(entries)
                   if isinstance(entry.get("payload"), dict) and entry["payload"].get("role") == "user"
                   and payload_text(entry["payload"]).strip()
                   and not payload_text(entry["payload"]).lstrip().startswith(MARKERS)), "")
    asked_for_plan = re.search(r"(?m)^(?![ \t]*>)[^\n]*청사진[^\n]*(?:제시해|보여\s*줘|제공해|작성해)", latest)
    approval = approval_request(answer)
    if not re.search(r"(?m)^#{2,6}[ \t]+[^\n]*청사진", answer) and not asked_for_plan and not approval:
        sys.exit(0)
    # 이전 작업의 스킬 호출이 무관한 답변을 차단하지 않도록 최근 대화만 확인
    recent_users = [index for index, entry in enumerate(entries)
                    if (entry.get("payload") or {}).get("role") == "user"
                    and not payload_text(entry["payload"]).lstrip().startswith(MARKERS)]
    start = recent_users[-3] if len(recent_users) >= 3 else 0
    if not any("harness-lab" in json.dumps(entry, ensure_ascii=False) for entry in entries[start:]):
        sys.exit(0)
    missing = codex_blueprint_gaps(answer)
    if approval or (asked_for_plan and re.search(r"승인용|before_sha256|edit_sha256|해시", asked_for_plan[0])):
        missing += plan_gaps(answer)
    if missing:
        print(json.dumps({"decision": "block", "reason": "청사진을 보완한 뒤 다시 제시하세요. 누락 또는 형식 오류: " + ", ".join(missing)}, ensure_ascii=False))
    sys.exit(0)

if is_agy:
    start = None
    users = 0
    for index in range(len(entries) - 1, -1, -1):
        entry = entries[index]
        if is_agy_skill_read(entry):
            start = index
            break
        if entry.get("type") == "USER_INPUT" and isinstance(entry.get("content"), str):
            match = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", entry["content"], re.S)
            text = match.group(1) if match else entry["content"]
            if text.strip() and not text.lstrip().startswith(MARKERS):
                if re.search(r"(?:^|\s)/?harness-lab\b", text):
                    start = index
                    break
                users += 1
                if users >= 3:
                    sys.exit(0)
    if start is None:
        sys.exit(0)
    last_user = max((index for index, entry in enumerate(entries) if entry.get("type") == "USER_INPUT"), default=-1)
    for index in range(start + 1, last_user):
        entry = entries[index]
        if entry.get("type") == "PLANNER_RESPONSE" and not entry.get("tool_calls") and isinstance(entry.get("content"), str):
            shown.append(entry["content"])
elif is_codex:
    start = None
    users = 0
    for index in range(len(entries) - 1, -1, -1):
        payload = entries[index].get("payload") or {}
        if payload.get("type") in ("function_call", "custom_tool_call"):
            raw = str(payload.get("arguments") or payload.get("input") or "")
            if "harness-lab/SKILL.md" in raw or "harness-lab\\SKILL.md" in raw:
                boundary = -1
                for previous in range(index - 1, -1, -1):
                    message = entries[previous].get("payload") or {}
                    if message.get("type") != "message" or message.get("role") != "user":
                        continue
                    text = payload_text(message).strip()
                    if not text or text.startswith(MARKERS):
                        continue
                    if re.fullmatch(r"(?:(?:이어서\s+)?(?:계속|진행|검토|승인|적용)|이어서)(?:해|해주세요|해줘|합니다|함)?[.!]?", text):
                        continue
                    boundary = previous
                    break
                visible = False
                for previous in range(boundary + 1, index):
                    message = entries[previous].get("payload") or {}
                    if message.get("type") == "message" and message.get("role") == "assistant" and message.get("phase") in ("final", "commentary"):
                        if not codex_blueprint_gaps(payload_text(message)):
                            visible = True
                start = boundary if visible else index
                break
        elif payload.get("type") == "message" and payload.get("role") == "user":
            text = payload_text(payload)
            if text.strip() and not text.lstrip().startswith(MARKERS):
                if re.search(r"(?:^|\s)[$/]?harness-lab\b", text):
                    start = index
                    break
                users += 1
                if users >= 3:
                    sys.exit(0)
    if start is None:
        sys.exit(0)
    last_user = max(
        (
            index for index, entry in enumerate(entries)
            if (entry.get("payload") or {}).get("type") == "message"
            and (entry.get("payload") or {}).get("role") == "user"
            and payload_text(entry.get("payload") or {}).strip()
            and not payload_text(entry.get("payload") or {}).lstrip().startswith(MARKERS)
        ),
        default=-1,
    )
    blueprint = ""
    for index in range(start + 1, len(entries)):
        payload = entries[index].get("payload") or {}
        if payload.get("type") == "message" and payload.get("role") == "assistant" and payload.get("phase") in ("final", "commentary"):
            text = payload_text(payload)
            normalized = re.sub(r"(?m)^\*\*([^*\n]+)\*\*:?\s*([^\n]*)$", r"## \1\n\2", text)
            if re.search(r"(?m)^#{2,6}[ \t]+(?:[^\n]*청사진[^\n]*|하네스 7요소|사람의 작업 절차|산출물 계약과 완료 기준|실행 모드|Agent 역할표와 선정 이유|Skill 목록|Orchestrator 흐름|테스트 프롬프트):?[ \t]*$", normalized):
                blueprint = text
    missing = codex_blueprint_gaps(blueprint) + plan_gaps(blueprint)
    if missing:
        sys.stderr.write("Codex 승인 질문 전에 청사진을 채팅 본문에 제시하세요. 누락: " + ", ".join(missing) + "\n아직 편집하지 않았으며 다음 사용자 메시지에서 승인 질문을 띄운다고 안내하세요.\n")
        sys.exit(2)
    sys.exit(0)
else:
    # 뒤에서부터 읽어 최근 사용자 메시지 3개 안의 harness-lab 호출 위치를 찾음
    start = None
    users = 0
    for index in range(len(entries) - 1, -1, -1):
        entry = entries[index]
        parts = parts_of(entry)
        if entry.get("type") == "assistant":
            if any(part.get("type") == "tool_use" and part.get("name") == "Skill" and str((part.get("input") or {}).get("skill", "")).split(":")[-1] == "harness-lab" for part in parts):
                start = index
                break
        elif entry.get("type") == "user":
            text = "\n".join(part.get("text", "") for part in parts if part.get("type") == "text")
            if text.strip() and not text.lstrip().startswith(MARKERS):
                users += 1
                if users >= 3:
                    sys.exit(0)
    if start is None:
        sys.exit(0)

    # 한 메시지의 블록은 같은 message.id로 나뉘어 기록되므로 id 단위로 도구 호출 여부를 봄
    def message_id(index):
        return (entries[index].get("message") or {}).get("id") or ("entry", index)

    tool_messages = {message_id(index) for index in range(start + 1, len(entries)) if entries[index].get("type") == "assistant" and any(part.get("type") == "tool_use" for part in parts_of(entries[index]))}
    last_user = max((index for index in range(len(entries)) if entries[index].get("type") == "user"), default=-1)
    for index in range(start + 1, last_user):
        entry = entries[index]
        if entry.get("type") == "assistant" and message_id(index) not in tool_messages:
            shown.extend(part.get("text", "") for part in parts_of(entry) if part.get("type") == "text")

shown = "\n".join(shown)

if BLOCK.search(shown):
    sys.exit(0)

# 계획 파일 참조는 해시가 맞고 변경 파일 경로가 화면에 보인 글에 모두 있을 때만 인정
for path, digest in REF.findall(shown):
    try:
        with open(path, "rb") as plan_file:
            raw = plan_file.read()
        if hashlib.sha256(raw).hexdigest() != digest:
            continue
        names = {name for change in json.loads(raw).get("changes", []) for name in change.get("before_sha256", {})}
    except (OSError, ValueError, AttributeError, TypeError):
        continue
    if names and all(name in shown for name in names):
        sys.exit(0)

sys.stderr.write("harness-lab 흐름에서 사용자가 볼 수 있는 청사진 없이 적용·승인을 질문 창으로 물으려 함. 점검 요약·변경 계획·영향·테스트를 담은 청사진 전문을 <harness-plan>...</harness-plan> 블록으로 질문 창 문구에 넣어 이번 응답에서 다시 물으세요. 태그 없이 전문만 적으면 인정하지 않습니다. 계획 파일 참조 <harness-plan-file>는 편집 승인용이라 참조만으로는 청사진을 보인 것으로 치지 않고, 변경 파일 경로가 모두 화면에 보인 글에 있어야 합니다.\n")
sys.exit(2)
'
