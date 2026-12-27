"use strict";

const APP = "chatgpt-tweaks";
const $ = (id) => document.getElementById(id);
const controls = {
  screenOptimization: $("screenOptimization"),
  dotsAutoSummary: $("dotsAutoSummary"),
  dotsCollapseCompleted: $("dotsCollapseCompleted"),
  newChatInstant: $("newChatInstant"),
  newChatLink: $("newChatLink"),
  menuLinks: $("menuLinks"),

  pasteTextThreshold: $("pasteTextThreshold"),
};

let tabId = null;
let state = null;
let settingsQueue = Promise.resolve();
let diagnosticBusy = false;


function setNotice(message = "", kind = "warn") {
  const el = $("notice");
  if (!message) {
    el.textContent = "";
    el.classList.add("hidden");
    return;
  }
  el.textContent = message;
  el.classList.remove("hidden");
  el.dataset.kind = kind;
}

function setEnabled(enabled) {
  document.querySelectorAll("input, select, button").forEach((el) => {
    if (el.id === "reloadPage") {
      el.disabled = false;
      return;
    }
    if (el.id === "runDiagnostic") {
      el.disabled = diagnosticBusy;
      return;
    }
    el.disabled = !enabled;
  });
}

function displayVersion(raw) {
  const value = String(raw || "");
  const match = value.match(/^(\d+)\.(\d+)\.0$/);
  return match ? match[1] + "." + match[2] : value;
}

function surfaceLabel(surface) {
  if (surface === "chat") return "Chat · 활성";
  if (surface === "work") return "Work · 비개입";
  return "판별 대기";
}

function render(snapshot) {
  if (!snapshot?.ok) return;
  state = snapshot;
  const settings = snapshot.settings || {};
  controls.screenOptimization.checked = settings.screenOptimization !== false;
  controls.dotsAutoSummary.checked = settings.dotsAutoSummary !== false;
  controls.dotsCollapseCompleted.checked = settings.dotsCollapseCompleted !== false;
  controls.newChatInstant.checked = settings.newChatInstant === true;
  controls.newChatLink.checked = !!settings.newChatLink;
  controls.menuLinks.checked = !!settings.menuLinks;
  controls.pasteTextThreshold.value = String(settings.pasteTextThreshold);
  $("surface").textContent = surfaceLabel(snapshot.surface);
  $("version").textContent = "v" + displayVersion(snapshot.version || chrome.runtime.getManifest().version);
  setEnabled(true);
}

async function currentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

async function send(type, extra = {}) {
  if (!tabId) throw new Error("NO_TAB");
  return chrome.tabs.sendMessage(tabId, {
    app: APP,
    type,
    ...extra,
  });
}



function downloadJson(filename, value) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function load() {
  $("version").textContent = "v" + displayVersion(chrome.runtime.getManifest().version);
  setEnabled(false);
  const tab = await currentTab();
  tabId = tab?.id || null;
  if (!tabId) {
    setNotice("현재 탭을 확인할 수 없습니다.");
    return;
  }
  try {
    const snapshot = await send("get-state");
    if (!snapshot?.ok) throw new Error(snapshot?.error || "LOAD_FAILED");
    render(snapshot);
    setNotice("");
  } catch (error) {
    $("surface").textContent = "비활성";
    setNotice("ChatGPT 탭에서 사용할 수 있습니다. 확장을 방금 설치했다면 chatgpt.com을 한 번 새로고침하세요.");
  }
}

function enqueueSettings(operation) {
  const result = settingsQueue.catch(() => {}).then(operation);
  settingsQueue = result;
  return result;
}

function patch(value) {
  return enqueueSettings(() => savePatch(value));
}

async function savePatch(patch) {
  try {
    const snapshot = await send("patch-settings", { patch });
    if (!snapshot?.ok) throw new Error(snapshot?.error || "PATCH_FAILED");
    render(snapshot);
    setNotice("");
    return true;
  } catch (error) {
    if (state?.ok) render(state);
    setNotice(error?.message || "설정을 적용하지 못했습니다. ChatGPT 탭을 새로고침한 뒤 다시 시도하세요.");
    return false;
  }
}

for (const key of ["screenOptimization", "newChatLink", "menuLinks", "dotsAutoSummary", "dotsCollapseCompleted", "newChatInstant"]) {
  controls[key].addEventListener("change", () => patch({ [key]: controls[key].checked }));
}

controls.pasteTextThreshold.addEventListener("change", () => patch({ pasteTextThreshold: Number(controls.pasteTextThreshold.value) }));


$("reloadPage").addEventListener("click", async () => {
  const button = $("reloadPage");
  if (button.disabled) return;
  button.disabled = true;
  try {
    const tabs = await chrome.tabs.query({ url: ["https://chatgpt.com/*"] });
    const targets = tabs.filter((tab) => Number.isInteger(tab.id));
    if (!targets.length) {
      setNotice("열려 있는 ChatGPT 탭이 없습니다.");
      return;
    }
    // Submit every request before waiting: reloading the active tab can close
    // this popup. No content-script connection is required after an upgrade.
    const results = await Promise.allSettled(
      targets.map(async (target) => chrome.tabs.reload(target.id))
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    setNotice(
      failed
        ? `새로고침 요청 ${targets.length - failed}개 · 실패 ${failed}개`
        : `${targets.length}개 ChatGPT 탭에 새로고침을 요청했습니다.`,
      failed ? "warn" : "ok"
    );
  } catch (error) {
    setNotice(error?.message || "ChatGPT 탭을 새로고침하지 못했습니다.");
  } finally {
    button.disabled = false;
  }
});


$("exportSettings").addEventListener("click", async () => {
  try {
    const result = await enqueueSettings(() => send("export-state"));
    if (!result?.ok || !result.state) throw new Error(result?.error || "EXPORT_FAILED");
    downloadJson(
      `chatgpt-tweaks-backup-${new Date().toISOString().slice(0, 10)}.json`,
      { app: "ChatGPT Tweaks", version: result.version, exportedAt: new Date().toISOString(), state: result.state }
    );
    setNotice("설정을 내보냈습니다.", "ok");
  } catch (error) {
    setNotice(error?.message || "설정을 내보내지 못했습니다.");
  }
});

// Reserve the replacement's position before asynchronous file reading.
function replaceSettings(type, readExtra, success, failure) {
  return enqueueSettings(async () => {
    try {
      const snapshot = await send(type, await readExtra());
      if (!snapshot?.ok) throw new Error(snapshot?.error || failure);
      render(snapshot);
      setNotice(success, "ok");
    } catch (error) {
      if (state?.ok) render(state);
      const message = error?.message || failure;
      setNotice(message);
    }
  });
}

$("importSettings").addEventListener("click", () => $("importSettingsFile").click());
$("importSettingsFile").addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  event.target.value = "";
  return replaceSettings("import-state", async () => {
    const data = JSON.parse(await file.text());
    return {value: data?.state || data};
  }, "설정을 가져왔습니다.", "설정 백업 파일을 가져오지 못했습니다.");
});


function formatDiagnostic(report) {
  const flag = value => value === null ? "해당 없음" : value === true ? "확인" : "미확인";
  const dotsReason = {
    disabled:'설정 꺼짐', selection:'텍스트 선택 중', hidden:'탭이 보이지 않음',
    'no-shell':'닷츠 대화 화면을 찾지 못함', 'multiple-shells':'닷츠 화면을 하나로 구분하지 못함',
    'no-group':'기본 대화 목록을 찾지 못함', 'no-messages':'과거 메시지를 안전하게 식별하지 못함',
    'multiple-histories':'대화 목록을 하나로 구분하지 못함', waiting:'목록을 찾았지만 아직 연결되지 않음',
    native:'과거 메시지는 닷츠 자체 최적화가 처리 중',
    marked:'과거 메시지에 최적화 표시 적용됨', unmarked:'목록은 연결됐지만 표시된 과거 메시지 없음'
  };
  return [
    "확장 버전: " + String(report.version || "미확인"),
    "화면: " + surfaceLabel(report.surface),
    ...(report.dotsOptimization ? ["닷츠 화면 최적화: " + (dotsReason[report.dotsOptimization.reason] || "미확인")] : []),
    "대화 이동 추적: " + flag(report.navigationTracking),
    "작성 영역: " + flag(report.composer),
    "ZIP 버튼: " + flag(report.toolbar)
  ].join("\n");
}

$("runDiagnostic").addEventListener("click", async () => {
  if (diagnosticBusy) return;
  diagnosticBusy = true;
  const button = $("runDiagnostic");
  const output = $("diagnosticResult");
  button.disabled = true;
  output.classList.remove("hidden");
  output.textContent = "확인 중…";
  try {
    const result = await send("diagnostic-snapshot");
    if (!result?.ok) throw new Error("DIAGNOSTIC_FAILED");
    output.textContent = formatDiagnostic(result);
  } catch {
    output.textContent = "현재 탭의 확장 연결을 확인하지 못했습니다. ChatGPT 탭을 새로고침한 뒤 다시 시도하세요.";
  } finally {
    diagnosticBusy = false;
    button.disabled = false;
  }
});

$("reset").addEventListener("click", () => {
  if (!confirm("ChatGPT Tweaks 설정을 초기화할까요?")) return;
  return replaceSettings("reset-settings", () => ({}), "설정을 초기화했습니다.", "초기화에 실패했습니다.");
});

load().catch(() => setNotice("확장 팝업 초기화에 실패했습니다."));
