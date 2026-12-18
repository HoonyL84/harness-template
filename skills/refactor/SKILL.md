---
name: refactor
description: Restructure existing code while preserving observable behavior. Not for changing requirements.
---

# 리팩토링

1. 보존할 반환값, 오류, 저장 형식, 부작용과 순서를 적는다.
2. 변경 전 대표 입력과 경계 입력의 동작을 테스트로 고정한다.
3. 구조만 바꾸고 같은 입력의 결과와 부작용을 비교한다.
4. 동작 차이는 숨기지 않는다. 의도적인 계약 변경은 별도 승인 대상으로 분리한다.
