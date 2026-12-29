# GPT Tweaks Desktop 0.10.0

Windows x64용 선택형 보조 도구입니다. 웹 확장과 독립적으로 작동하며 별도 드라이버나 관리자 설치가 필요하지 않습니다. 테스트판의 EXE를 실행하면 창과 알림 영역 아이콘이 열립니다. 창의 X는 알림 영역으로 숨기며 메뉴의 **종료**는 실행과 감시를 끝냅니다. 설치 및 자동 시작 등록은 하지 않습니다.

## 사용법

- **원본 ZIP**: 선택한 원본을 변환하지 않고 한 ZIP에 보관합니다. 같은 이름은 순번으로 구분합니다.
- **장축 분할 ZIP**: 장축 PNG/JPEG를 폭 그대로 PNG 조각으로 나눕니다. `original/`에 원본, `tiles/`에 조각, `manifest.json`에 순서·좌표·원본 해시를 넣습니다. 원본과 파생본은 별개입니다. 분할이 불가능하면 원본 ZIP을 이용하세요.
- **클립보드 TXT**: 현재 텍스트를 UTF-8 파일로 그대로 저장합니다. 선택 단축키 **Ctrl+Alt+Shift+Y**로 파일·이미지·텍스트를 변환할 수도 있습니다. 이미지가 픽셀로만 복사된 경우 생성된 PNG는 원본 파일이 아닌 파생본으로 표시합니다.
- **ChatGPT 받아쓰기 텍스트 자동 표시 (실험)**: 기본 꺼짐입니다. 전경의 Microsoft Store ChatGPT 앱에서 사용자 시작 받아쓰기, 유일한 컨트롤, 숨김 상태와 실행 패턴이 확인되는 경우에만 한 번 표시합니다. 실제 앱의 UIA 호환성은 아직 확인되지 않았습니다. 확인하지 못하면 아무것도 누르지 않습니다. 녹음·첨부·전송을 시작하지 않고 전사 내용을 읽거나 저장하지 않습니다.

처리는 이 PC 안에서 이뤄집니다. 만들어진 파일을 직접 첨부할 수 있습니다. 원본, 클립보드, 기존 결과 파일을 덮어쓰지 않습니다. UIA 기능을 켰을 때만 전경 창 변경을 받아 공식 앱의 접근성 요소를 확인하며, 짧게 몰린 이벤트를 합쳐 처리합니다. 상시 폴링, 전역 키 훅, 앱 패치, Native Messaging, CDP, 자동 전송은 없습니다.

## 범위와 검사

- 분할 기준: 방향 정규화 후 폭 690px 이상, 높이:폭 20:9 이상. 한 조각 높이는 `min(2048, round(width × 20/9))`. 입력당 16,000,000px·24조각·파생 PNG 64MiB 이하, 전체 조각 256개 이하. 전체 원본 500MiB, 결과 512MiB 이하. 초과·손상·취소 시 부분 ZIP을 정상 결과로 내놓지 않습니다.
- 웹 확장과 같은 ZIP 구조·manifest 버전·좌표 기준을 씁니다. Desktop은 사용자가 고른 파일을 로컬 ZIP으로 만들므로 웹 자동 첨부 지원/제한과는 별개입니다. Desktop 분할 중 오류가 생기면 그 ZIP을 내놓지 않으며 원본 ZIP은 독립적으로 사용할 수 있습니다.
- .NET 10 SDK로 Linux에서 core 자동 검사 및 Windows x64 자체 포함 교차 빌드했습니다. 실제 Windows에서 WIC 이미지 디코딩·EXIF 처리, 트레이, 단축키, 공식 ChatGPT UIA 및 앱 성능은 실행 검증하지 않았습니다.
- 공식 앱 대상: 패키지 계열 `OpenAI.Codex_2p2nqsd0c76g0`, 실행 파일 `ChatGPT.exe`. 다른 앱/브라우저, 앱 창이 가려지거나 녹음 제어가 불명확한 경우 미지원입니다. [앱 패키지 확인 사례](https://github.com/openai/codex/issues/52066) · [OpenAI 받아쓰기 사용법](https://help.openai.com/en/articles/6825453-chatgpt-release-notes#november-18-2026) · [Microsoft UIA 이벤트](https://learn.microsoft.com/windows/win32/winauto/uiauto-eventsforclients) · [FlaUI 5.0.0](https://github.com/FlaUI/FlaUI/releases/tag/v5.0.0).

### 소스에서 빌드·검사

```sh
dotnet run --project desktop/Tests/GptTweaks.Core.Tests.csproj -c Release
dotnet publish desktop/App/GptTweaks.Windows.csproj -c Release -r win-x64 \
  -p:SelfContained=true -p:PublishSingleFile=true \
  -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -p:DebugSymbols=false
```

배포 패키지에는 .NET/Core/WindowsDesktop, FlaUI, Interop.UIAutomationClient 및 System.Management 라이선스 고지를 포함합니다.
