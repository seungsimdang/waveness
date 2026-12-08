#!/bin/sh
# PreToolUse(TodoWrite|TaskCreate|TaskUpdate, Codex update_plan, Antigravity update_steps) 훅(차단): 체크리스트·할 일 항목을 영어만으로 작성하는 것을 막음
# 검사 대상: TodoWrite의 todos[].content·activeForm, TaskCreate·TaskUpdate의 subject·activeForm, update_plan의 plan[].step, update_steps의 steps[].title
# 판정 기준: 영문([A-Za-z])이 포함된 항목에 한글([가-힣])이 한 글자도 없으면 차단
# 한글과 영문 식별자·경로가 섞인 항목(예: "feature/foo 원격 푸시")과 상태 변경만 하는 TaskUpdate 호출은 허용
# JSON 해석 실패나 알 수 없는 도구는 통과

input=$(cat)

printf '%s' "$input" | python3 -c '
import json, re, sys

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

if data.get("hook_event_name") not in (None, "", "PreToolUse"):
    sys.exit(0)

tool = str(data.get("tool_name") or "")
tool_input = data.get("tool_input") or {}
if not isinstance(tool_input, dict):
    sys.exit(0)

items = []

def add(value):
    if isinstance(value, str):
        text = value.strip()
        if text:
            items.append(text)

if tool == "update_steps":
    for step in tool_input.get("steps") or []:
        if isinstance(step, dict):
            add(step.get("title"))
elif tool == "TodoWrite":
    for todo in tool_input.get("todos") or []:
        if isinstance(todo, dict):
            add(todo.get("content"))
            add(todo.get("activeForm"))
elif tool in ("TaskCreate", "TaskUpdate"):
    add(tool_input.get("subject"))
    add(tool_input.get("activeForm"))
elif tool == "update_plan":
    for step in tool_input.get("plan") or []:
        if isinstance(step, dict):
            add(step.get("step"))
else:
    sys.exit(0)

offenders = []
for text in items:
    if re.search(r"[A-Za-z]", text) and not re.search(r"[가-힣]", text):
        offenders.append(text[:80])

if offenders:
    sample = " / ".join(offenders[:3])
    sys.stderr.write(
        "체크리스트·할 일 항목은 한국어로 작성해야 합니다. 영문만 있는 항목: "
        + sample
        + "\n"
    )
    sys.exit(2)
'
