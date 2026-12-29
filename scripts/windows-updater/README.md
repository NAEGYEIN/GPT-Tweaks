# GPT Tweaks Web 업데이트 도구 (Windows)

기존 `chatgpt-tweaks` 폴더와 브라우저 확장 등록을 유지하면서 공식 안정판 웹 확장의 관리 파일만 교체합니다. Windows 보조 프로그램은 설치·갱신하지 않습니다.

1. 업데이터 ZIP을 설치 폴더 바깥에 풉니다.
2. Chrome·Brave·Edge를 닫습니다. 폴더를 동기화하는 경우 두 PC에서 해당 폴더 동기화를 잠시 멈춥니다.
3. `Update-Latest-Public.cmd`를 실행하고 **기존** `chatgpt-tweaks` 폴더의 전체 경로를 입력합니다. 표시된 `PUBLIC-버전`을 입력하면 진행하며, Enter만 누르면 변경 없이 취소합니다.
4. 기존 브라우저 프로필에서 `chrome://extensions` 또는 `brave://extensions`를 열어 **기존 GPT Tweaks 항목만 새로고침**합니다. 제거하거나 새 경로로 설치하지 않습니다. 새 버전과 설정을 확인한 후 동기화를 다시 켭니다.

`Check-Latest-Public.cmd`는 최신 공식 Web ZIP을 내려받아 GitHub 제공 SHA-256과 버전·파일 구성을 점검합니다. 설치 폴더에는 쓰지 않습니다. 정식 안정판의 정확한 `GPT-Tweaks-vX.Y.Z.zip`만 사용하고, GitHub 자동 생성 Source code ZIP이나 Windows 프로그램 ZIP은 사용하지 않습니다.

## 실패·복구

- 중간 오류가 나면 관리 파일을 백업으로 원복하고 해시를 재검사합니다. 정상 동작 중인 확장 등록, 프로필, 사용자가 둔 추가 파일은 건드리지 않습니다.
- 강제 종료나 복구 실패로 `.chatgpt-tweaks-pending`가 남으면 백업/마커를 삭제하지 마세요. 브라우저와 동기화를 계속 멈춘 상태에서 `Recover-Public-Update.cmd`를 실행하고 기존 설치 폴더 및 `ROLLBACK`을 입력합니다. 이 도구가 만든 것으로 검증된 마커만 복구합니다. 다른 도구가 만든 마커는 변경하지 않습니다.
- 업데이트가 끝났어도 `chatgpt-tweaks-backup-public-…`를 보관합니다. 작업 디렉터리에 사용자가 추가한 파일이나 브라우저 프로필은 백업/복구 대상이 아닙니다. 실제 사용을 확인할 때까지 옛 버전을 삭제하지 마세요.
- 이 도구는 브라우저를 강제 종료하거나 확장을 자동 재등록하지 않습니다. Windows 사용자 PC에서의 설치 검증은 이 패키지의 합성 검사와 별개입니다.

개발 검사: PowerShell에서 저장소 루트의 `tests/windows-updater.test.ps1` 실행.
