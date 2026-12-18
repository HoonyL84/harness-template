---
name: bugfix
description: Reproduce and isolate a defect before fixing it. Not for new behavior or cleanup.
---

# 버그 수정

1. 기대 결과와 실제 결과를 분리하고, 가장 작은 실패 테스트를 먼저 실행한다.
2. 입력에서 잘못된 상태까지 호출 경로를 좁힌다. 재현 불가 시 부족한 증거를 밝힌다.
3. 원인만 수정하고 같은 테스트가 통과하는지, 인접 정상 경로가 유지되는지 확인한다.
4. 재현 조건, 근본 원인, 변경 전후 실행 결과를 남긴다. 추측으로 예외를 삼키지 않는다.
