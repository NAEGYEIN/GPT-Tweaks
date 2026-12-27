# ChatGPT Tweaks

> 나: 이전 답변 한 줄만 다시 볼게.  
> 스크롤바: **2부 시작합니다.**

긴 ChatGPT 대화에서 스크롤, 붙여넣기, 전송을 덜 번거롭게 하는 Chrome·Brave용 확장 프로그램입니다.

**[⬇️ v0.8.5 ZIP 받기](https://github.com/NAEGYEIN/GPT-Tweaks/releases/download/v0.8.5/GPT-Tweaks-v0.8.5.zip)** · [릴리스 기록](https://github.com/NAEGYEIN/GPT-Tweaks/releases/tag/v0.8.5) · [MIT](LICENSE)

## 뭐가 편해지나요?

**🧵 대화가 길어졌을 때**  
화면 밖에 쌓인 이전 답변은 그리기를 미뤄 브라우저가 한꺼번에 처리할 일을 줄입니다. 대화 내용은 지우지 않습니다.

**📎 초안 전체를 붙여넣을 때**  
입력창에 긴 벽을 쌓는 대신, 설정한 길이 이상이면 TXT로 첨부할 수 있어요. 짧은 글은 그대로 붙습니다.

**⌨️ 줄만 바꾸려다가 보내 버렸을 때**  
확장은 전송·줄바꿈 키에 개입하지 않습니다. 원하는 키는 ChatGPT 자체 설정에서 바꾸세요.

## 0.9 검토본

- 닷츠 요약은 기본으로 열고, 완료 활동은 기본으로 접습니다. 각각 설정 가능하며 직접 조작한 상태를 존중합니다.
- L/H 모델 전환 버튼과 전용 자동 제어 코드를 삭제합니다. Z와 ChatGPT 기본 모델 선택기를 유지합니다. 새 일반 채팅에서만 Instant를 시작 값으로 바꾸는 선택 기능은 실기 검증 전 기본 OFF입니다.
- 아래 ZIP 링크는 여전히 현재 공개판(0.8.5)입니다.

## 설치

1. 위의 **v0.8.5 ZIP**을 내려받아 풉니다. GitHub의 자동 생성 `Source code` ZIP이 아니라 `GPT-Tweaks-v0.8.5.zip`을 받으세요.
2. Chrome은 `chrome://extensions`, Brave는 `brave://extensions`에서 **개발자 모드**를 켭니다.
3. **압축해제된 확장 프로그램을 로드**를 눌러 `manifest.json`이 있는 폴더를 고르고, ChatGPT 탭을 새로고침합니다.

## 적용 범위

- 사이트 접근 권한은 `https://chatgpt.com/*`에 한정됩니다. 첨부는 ChatGPT의 기본 업로드 경로로 전달합니다.
- ChatGPT 화면에 따라 동작이 다를 수 있어요. 공개판에서는 Dots의 TXT·이미지 첨부 최적화가 일부 적용되지 않습니다.
- 닷츠 창 영역이 여러 개여도 기본 대화 목록이 하나로 확인될 때만 화면 밖 과거 메시지를 처리합니다. 실제 대화 목록이 둘 이상이면 적용하지 않습니다. 닷츠가 이미 처리를 생략한 메시지, 입력창, 답글과 활동 패널에는 적용하지 않습니다. 확장 팝업의 진단에서 현재 상태를 확인할 수 있습니다.
- OpenAI와 제휴하지 않은 독립 프로젝트입니다. 광고 차단 확장 프로그램은 아닙니다.

## 개발 · 라이선스

Node.js에서 `npm run build`를 실행하면 `dist/extension`이 만들어집니다. 빌드에 `npm install`은 필요 없습니다. 검사는 `npm test`입니다.

[MIT](LICENSE). 함께 배포하는 fflate의 [MIT 라이선스와 저작권 표시](src/vendor-fflate-LICENSE.txt)는 별도로 유지합니다.
