#!/bin/sh
# PreToolUse(Edit|Write|NotebookEdit, 파일 쓰는 Bash) 훅(차단): 사용자가 요청하지 않은 메모리 저장을 막음
# 대상은 Claude 프로필의 projects/<프로젝트>/memory/ 아래 파일 쓰기, 읽기와 조회는 통과
# 통과: 이번 턴 사용자 메시지(시작 메시지, 작업 중 queued_command, 질문 창 답)에 메모리 저장·갱신 요청 표현이 있음("메모리 업데이트해", "기억해" 등)
# 질문 창 답은 고른 답만 기록되므로 메모리를 묻는 질문에 수정 쪽 답("업데이트" 등)을 고른 경우도 요청으로 봄
# 부정 표현("메모리에 저장하지 마")과 동사 없이 "기억"만 들어 있는 문장은 요청으로 보지 않고, 요청보다 뒤에 온 부정 표현은 요청을 취소함
# transcript를 읽지 못하면 막지 않고 통과, subagent 호출은 대상에서 제외

input=$(cat)

printf '%s' "$input" | python3 -c '
import json, re, shlex, sys

REDIRECT = re.compile(r"[\x27][^\x27]*[\x27]|\"(?:\\.|[^\"\\])*\"|\\.|(?:&?>>?|<>)\s*(?P<path>\"[^\"]+\"|[\x27][^\x27]+[\x27]|[^\s;&|<>]+)")
MEMORY = re.compile(r"(^|/)projects/[^/]+/memory/")
REQUEST = re.compile(r"(메모리|기억|memory)[^\n.?!]{0,12}?(업데이트|저장|추가|갱신|기록|수정|삭제|정리|반영|update|save|add)|기억(?:해|하)|잊지\s*마|remember\s+(?:this|that|to)", re.I)
DENIED = re.compile(r"(?:기억|메모리|memory|저장|remember)[^\n.!?]{0,26}(?:하지\s*(?:마|말|않)|말아|말고|안\s*해)|\b(?:do not|don.t|never)\s+(?:save|remember)", re.I)
APPROVAL_ENDING = re.compile(r"^(?:해(?:\s*(?:줘|주세요))?|하(?:고|도록|라|세요)|해라|해주십시오|해\s*주시기\s*바랍니다|\s*승인(?:하고(?=\s|$)|(?:해|함|합니다)?\s*(?:[.!\n]|$))|\s*(?:[.!\n]|$))")
QUESTION_ENDING = re.compile(r"(?:[?？]|(?:수 있|가능|될까|하겠|인가|해도)[^.!\n]{0,16}$)")
MEMORY_TOPIC = re.compile(r"메모리|기억|memory", re.I)
ANSWER_VERB = re.compile(r"업데이트|저장|추가|갱신|기록|수정|삭제|정리|반영|update|save|add", re.I)
ANSWER_REFUSAL = re.compile(r"안\s*함|않|말기|말고|보류|그대로|취소|두기")
MARKERS = ("<hook_prompt", "<system-reminder", "<task-notification", "<agent-message", "[Request interrupted")

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

if data.get("hook_event_name") != "PreToolUse" or data.get("agent_id"):
    sys.exit(0)

args = data.get("tool_input") or {}

if data.get("tool_name") == "Bash":
    command = str(args.get("command") or "")
    touched = any(m.group("path") and MEMORY.search(m.group("path").strip(chr(34) + chr(39)))
                  for m in REDIRECT.finditer(command))
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|<>\n")
        lexer.whitespace_split = True
        lexer.whitespace = " \t\r"
        segments = [[]]
        tokens = iter(lexer)
        for token in tokens:
            if token in (";", "&&", "||", "|", "&") or "\n" in token and not token.strip(";&|\n"):
                segments.append([])
            elif re.fullmatch(r"[<>]+", token):
                next(tokens, None)
            else:
                segments[-1].append(token)
        for tokens in filter(None, segments):
            program, *args = tokens
            files = [arg for arg in args if not arg.startswith("-")]
            if program == "cp":
                target = next((arg.split("=", 1)[1] for arg in args if arg.startswith("--target-directory=")), None)
                if not target:
                    target = next((value for option, value in zip(args, args[1:]) if option in ("-t", "--target-directory")), None)
                files = [target] if target else files[-1:]
            elif program not in ("mv", "touch", "tee") and not (program == "sed" and any(arg.startswith("-i") for arg in args)):
                continue
            touched |= any(MEMORY.search(arg) for arg in files)
    except ValueError:
        pass
else:
    touched = bool(MEMORY.search(str(args.get("file_path") or args.get("notebook_path") or "")))

if not touched:
    sys.exit(0)

try:
    with open(data.get("transcript_path") or "", encoding="utf-8") as handle:
        entries = [json.loads(line) for line in handle if line.strip()]
except Exception:
    sys.exit(0)

# 도구 거부·오류 결과는 toolUseResult가 문자열이라 dict일 때만 질문 창 답으로 취급
def answers_of(entry):
    result = entry.get("toolUseResult")
    answers = result.get("answers") if isinstance(result, dict) else None
    return answers if isinstance(answers, dict) else None

def text_of(entry):
    if entry.get("type") == "attachment":
        attachment = entry.get("attachment") or {}
        return str(attachment.get("prompt") or "") if attachment.get("type") == "queued_command" else ""
    if entry.get("type") != "user" or entry.get("isMeta"):
        return ""
    answers = answers_of(entry)
    if answers is not None:
        # 고른 답에는 대상이 빠지므로 메모리를 묻는 질문의 수정 쪽 답은 요청 문장으로 바꿔 판정함
        return "\n".join(
            "메모리 업데이트해"
            if MEMORY_TOPIC.search(str(question)) and ANSWER_VERB.search(str(value)) and not ANSWER_REFUSAL.search(str(value)) and not DENIED.search(str(value))
            else str(value)
            for question, value in answers.items()
        )
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, str):
        return content
    return "\n".join(part.get("text", "") for part in content or [] if isinstance(part, dict) and part.get("type") == "text")

def requested(text):
    for clause in re.split(r"(?<=[.!?？])\s+|\n", text):
        found = REQUEST.search(clause)
        if found:
            rest = clause[found.end():]
            if re.match(r"^하고(?:\s|$)", rest) or (
                not QUESTION_ENDING.search(clause[found.start():])
                and (APPROVAL_ENDING.match(rest) or found.group().endswith("기억해")
                     or found.group().lower().startswith(("remember ", "잊지")))
            ):
                return True
    return False

# 이번 턴 시작 메시지부터 그 뒤 작업 중 메시지(queued_command)·질문 창 답까지 순서대로 보고, 더 뒤의 부정 표현이 앞선 요청을 취소함
# 요청 뒤에 다른 작업 중 메시지가 와도 요청을 놓치지 않도록 마지막 메시지 하나만 보지 않음
turn = []
for entry in reversed(entries):
    text = text_of(entry).strip()
    if not text or text.startswith(MARKERS):
        continue
    turn.append(text)
    if entry.get("type") == "user" and answers_of(entry) is None:
        break
allowed = False
for text in reversed(turn):
    if DENIED.search(text):
        allowed = False
    elif requested(text):
        allowed = True
if allowed:
    sys.exit(0)

sys.stderr.write(
    "차단: 사용자가 요청하지 않은 메모리 저장입니다. 이번 턴 사용자 메시지(작업 중 메시지 포함)에 메모리 저장·업데이트 요청이 없습니다.\n"
    "방침은 대화 안에서 지키고 작업 상태는 STATUS·HANDOFF에 적으세요. 저장이 필요하면 사용자에게 먼저 요청하세요.\n"
)
sys.exit(2)
'
