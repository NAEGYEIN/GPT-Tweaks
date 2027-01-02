"use strict";

// One existing managed script is a dual entry point. The MV3 worker only
// handles explicit popup maintenance messages; it has no DOM or startup task.
function installReloadCoordinator() {
  const APP = "chatgpt-tweaks";
  const HOST = "https://chatgpt.com";
  const MATCH = "https://chatgpt.com/*";
  const MAX_CONCURRENT = 4;
  const TIMEOUT = 5000;
  let active = null;
  let last = null;
  const isTarget = url => {
    try { const u = new URL(url); return u.origin === HOST && !u.username && !u.password; }
    catch { return false; }
  };
  const emptyCounts = () => ({total:0,requested:0,protected:0,unknown:0,error:0});
  const snapshot = () => {
    const current = active || last;
    return current ? {phase:current.phase,counts:{...current.counts},queryFailed:current.queryFailed === true} : {phase:"idle"};
  };
  function bounded(operation) {
    let timer;
    return Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("RELOAD_TIMEOUT")), TIMEOUT);
    })]).finally(() => clearTimeout(timer));
  }
  const available = (tab, expected) => tab?.id === expected.id && tab.url === expected.url &&
    isTarget(tab.url) && !tab.pendingUrl && !tab.discarded && !tab.frozen && tab.status === "complete";
  const classify = value => value?.ok && value.status === "busy" ? "protected" : "unknown";
  async function refreshTab(tab, operation) {
    if (!available(tab, tab)) return "unknown";
    let before, prepared;
    // The tab may have moved or vanished after the original list was obtained.
    try {
      before = await bounded(() => chrome.tabs.get(tab.id));
      if (!available(before, tab)) return "unknown";
      prepared = await bounded(() => chrome.tabs.sendMessage(tab.id,
        {app:APP,type:"reload-prepare",operation,expectedUrl:tab.url}, {frameId:0}));
    } catch { return "unknown"; }
    if (!prepared?.ok || prepared.status !== "clear" || typeof prepared.lease !== "string") return classify(prepared);
    try {
      const current = await bounded(() => chrome.tabs.get(tab.id));
      if (!available(current, tab)) return "unknown";
    } catch { return "unknown"; }
    // A document-local one-shot lease binds the original composer and route.
    // No tabs.reload fallback: content rechecks synchronously before requesting
    // its own reload, so a tab navigating elsewhere cannot be accidentally hit.
    try {
      const result = await bounded(() => chrome.tabs.sendMessage(tab.id,
        {app:APP,type:"reload-commit",operation,expectedUrl:tab.url,lease:prepared.lease}, {frameId:0}));
      if (result?.ok && result.status === "requested") return "requested";
      if (result?.status === "error" || result?.ok === false) return "error";
      return classify(result);
    } catch { return "error"; } // Delivery may have occurred, never retry.
  }
  async function run(job) {
    try {
      const tabs = await bounded(() => chrome.tabs.query({url:[MATCH]}));
      const targets = new Map();
      for (const tab of tabs || []) {
        if (!Number.isInteger(tab?.id) || (tab.url && !isTarget(tab.url))) continue;
        const prior = targets.get(tab.id);
        if (prior && prior.url !== tab.url) targets.set(tab.id,{...prior,conflict:true});
        else if (!prior) targets.set(tab.id,tab);
      }
      const list = [...targets.values()];
      job.counts.total = list.length;
      let index = 0;
      async function consume() {
        while (index < list.length) {
          const tab = list[index++];
          const result = tab.conflict ? "unknown" : await refreshTab(tab,job.operation);
          job.counts[result] += 1;
        }
      }
      await Promise.all(Array.from({length:Math.min(MAX_CONCURRENT,list.length)},consume));
    } catch { job.queryFailed = true; }
    finally {
      job.phase = "complete";
      if (active === job) { last=job; active=null; }
    }
  }
  chrome.runtime.onMessage.addListener((message,sender,sendResponse) => {
    if (sender?.id !== chrome.runtime.id || sender?.url !== chrome.runtime.getURL("popup/popup.html") ||
        message?.app !== APP || !["reload-all-start","reload-all-status","reload-all-wait"].includes(message.type)) return;
    if (message.type === "reload-all-start" && !active) {
      const job={phase:"running",operation:crypto.randomUUID(),counts:emptyCounts(),queryFailed:false};
      active=job;
      job.promise=run(job);
    }
    // Reopened popup joins the same job; closing the sender does not control
    // the worker chain. No timer/polling or automatic retry follows completion.
    if (!active || message.type === "reload-all-status") { sendResponse({ok:true,job:snapshot()}); return; }
    active.promise.then(() => sendResponse({ok:true,job:snapshot()}));
    return true;
  });
}

function initializePopup() {
  const APP = "chatgpt-tweaks";
  const $ = (id) => document.getElementById(id);
  const controls = {
    screenOptimization: $("screenOptimization"),
    dotsAutoSummary: $("dotsAutoSummary"),
    dotsCollapseCompleted: $("dotsCollapseCompleted"),
    newChatInstant: $("newChatInstant"),
    newChatLink: $("newChatLink"),
    menuLinks: $("menuLinks"),
    splitLongImageZip: $("splitLongImageZip"),
    experimentalChatAttachments: $("experimentalChatAttachments"),
    experimentalDotsAttachments: $("experimentalDotsAttachments"),
    dictationTextDefault: $("dictationTextDefault"),

    pasteTextThreshold: $("pasteTextThreshold"),
  };

  let tabId = null;
  let state = null;
  let settingsQueue = Promise.resolve();
  let diagnosticBusy = false;
  let reloadBusy = false;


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
        el.disabled = reloadBusy;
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
    if (surface === "dots") return "닷츠 · 기능별 지원";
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
    controls.splitLongImageZip.checked = settings.splitLongImageZip === true;
    controls.experimentalChatAttachments.checked = settings.experimentalChatAttachments === true;
    controls.experimentalDotsAttachments.checked = settings.experimentalDotsAttachments === true;
    controls.dictationTextDefault.checked = settings.dictationTextDefault === true;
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

  for (const key of ["screenOptimization", "newChatLink", "menuLinks", "dotsAutoSummary", "dotsCollapseCompleted", "newChatInstant", "splitLongImageZip", "dictationTextDefault", "experimentalChatAttachments", "experimentalDotsAttachments"]) {
    controls[key].addEventListener("change", () => patch({ [key]: controls[key].checked }));
  }

  controls.pasteTextThreshold.addEventListener("change", () => patch({ pasteTextThreshold: Number(controls.pasteTextThreshold.value) }));


  function renderReloadJob(job) {
    const output = $("reloadResult");
    const button = $("reloadPage");
    reloadBusy = job?.phase === "running";
    button.disabled = reloadBusy;
    if (!job || job.phase === "idle") {
      output.textContent = "현재 보관된 새로고침 집계 없음. 작업자 종료 시 집계가 남지 않을 수 있습니다.";
      return;
    }
    const c = job.counts;
    if (!c) {
      output.textContent = "새로고침 상태를 확인할 수 없습니다. 자동 재시도하지 않습니다.";
      return;
    }
    const summary = `대상 ${c.total} · 요청 ${c.requested} · 보호 ${c.protected} · 판별 불가 ${c.unknown} · 실패/확인 불가 ${c.error}`;
    output.textContent = job.phase === "running" ? "확인 및 요청 중… " + summary :
      (job.queryFailed ? "대상 탭 조회 실패. 자동 재시도하지 않습니다. " : "") + summary +
      ". 요청은 실제 로드 완료를 뜻하지 않습니다.";
  }

  async function requestReloadJob(type) {
    if (typeof chrome.runtime.sendMessage !== "function") return;
    try {
      const report = await chrome.runtime.sendMessage({app:APP, type});
      if (!report?.ok) throw new Error("RELOAD_JOB_UNAVAILABLE");
      renderReloadJob(report.job);
      if (type === "reload-all-status" && report.job?.phase === "running") await requestReloadJob("reload-all-wait");
    } catch {
      reloadBusy = false;
      $("reloadPage").disabled = false;
      $("reloadResult").textContent = "새로고침 작업 또는 집계를 확인할 수 없습니다. 자동 재시도하지 않습니다.";
    }
  }

  $("reloadPage").addEventListener("click", async () => {
    const button = $("reloadPage");
    if (reloadBusy || button.disabled) return;
    reloadBusy = true;
    button.disabled = true;
    $("reloadResult").textContent = "모든 ChatGPT 탭 확인 중…";
    await requestReloadJob("reload-all-start");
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
      marked:'과거 메시지에 최적화 표시 적용됨(속도는 별도 검사)', unmarked:'목록은 연결됐지만 표시된 과거 메시지 없음'
    };
    const panelState = {disabled:"설정 꺼짐", unknown:"제어 버튼 미확인", open:"열림", closed:"접힘"};
    const dictationState = {disabled:"설정 꺼짐", "not-verified":"지원 미확인", checking:"상태 확인 중", shown:"문자 표시 확인", unsupported:"지원되지 않거나 미확인", unconfirmed:"조작 결과 미확인", manual:"수동 변경 존중"};
    const linkState = value => value ? "설정 켜짐 · 실제 새 탭 미검사" : "설정 꺼짐";
    return [
      "확장 버전: " + String(report.version || "미확인"),
      "화면: " + surfaceLabel(report.surface),
      ...(report.dotsOptimization ? ["닷츠 화면 최적화: " + (dotsReason[report.dotsOptimization.reason] || "미확인")] : []),
      ...(report.dotsPanels ? [
        "닷츠 요약: " + (panelState[report.dotsPanels.summary] || "미확인"),
        "완료 활동: " + (panelState[report.dotsPanels.completed] || "미확인"),
      ] : []),
      ...(report.dotsLinks ? [
        "새 채팅 링크: " + linkState(report.dotsLinks.newChat),
        "메뉴 링크: " + linkState(report.dotsLinks.menu),
      ] : []),
      ...(report.dictationText ? ["받아쓰기 글 보기: " + (dictationState[report.dictationText] || "미확인")] : []),
      "대화 이동 추적: " + flag(report.navigationTracking),
      "작성 영역: " + flag(report.composer),
      "ZIP 버튼: " + flag(report.toolbar) + (report.toolbar ? " · 파일 전달 미검사" : "")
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
  void requestReloadJob("reload-all-status");
  return {load, patch};

}

const popupApi = typeof document === "undefined" ? (installReloadCoordinator(), null) : initializePopup();
const load = popupApi?.load;
const patch = popupApi?.patch;
