#!/bin/sh
# UserPromptSubmit 훅: 사용자 메시지에 best practice 키워드가 있으면 원문을 먼저 열고 권장안 하나만 답하라는 조건부 리마인더를 컨텍스트에 추가
# 질문인지 여부는 셸 패턴으로 판정 불가 - 키워드로 1차 필터 후 판단은 응답 모델에 위임
# 원문 조회와 링크 유무는 require-source-before-best-practice-edit.sh가 Stop에서 검사함

input=$(cat)
prompt=$(printf '%s' "$input" | sh "$(dirname "$0")/user-prompt-text.sh")

if printf '%s' "$prompt" | grep -qiE 'best[ _-]?practice|베스트[ ]?프랙티스'; then
  echo "best practice 키워드 감지: 사용자가 best practice가 무엇인지 또는 무언가가 best practice에 맞는지 묻는 질문이면 답하기 전에 공식 문서나 실제 제품 화면의 원문을 열어 읽을 것. 검색 결과 요약은 원문이 아님. 원문을 읽기 전에 글을 써야 하면 확인할 수 없습니다. 원문을 읽고 판정하겠습니다.로 시작하고 네·아니요로 먼저 판정하지 말 것. 원문을 읽은 뒤에는 권장안 하나를 단정적으로 답하고, 읽은 원문의 전체 URL과 짧은 이유만 덧붙일 것. 원문에서 기준을 찾지 못하면 확인할 수 없습니다.로 답하고 찾아본 곳을 적을 것. 찬반 의견 나열·출처별 견해 비교·선택지 제시 금지. 키워드를 언급만 한 메시지(규칙·훅 요청 등)면 해당 없음."
fi

exit 0
