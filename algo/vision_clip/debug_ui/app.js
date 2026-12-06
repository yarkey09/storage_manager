const state = {
  variant: "int8",
  source: null,
  sourceType: null,
  samples: [],
  sampleFilter: "image",
  result: null,
  busy: false,
  counts: { int8: 0, fp32: 0 },
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

const elements = {
  runtimeText: $("#runtimeText"),
  libraryCount: $("#libraryCount"),
  fileInput: $("#fileInput"),
  dropZone: $("#dropZone"),
  selectedFile: $("#selectedFile"),
  fileKind: $("#fileKind"),
  fileName: $("#fileName"),
  fileMeta: $("#fileMeta"),
  clearFile: $("#clearFile"),
  sampleGrid: $("#sampleGrid"),
  topk: $("#topkInput"),
  interval: $("#intervalInput"),
  frames: $("#framesInput"),
  analyze: $("#analyzeButton"),
  resultTitle: $("#resultTitle"),
  modelBadge: $("#modelBadge"),
  rawButton: $("#rawButton"),
  emptyState: $("#emptyState"),
  resultContent: $("#resultContent"),
  mediaFrame: $("#mediaFrame"),
  mediaType: $("#mediaType"),
  mediaDimensions: $("#mediaDimensions"),
  mediaId: $("#mediaId"),
  tagCount: $("#tagCount"),
  tagList: $("#tagList"),
  totalTime: $("#totalTime"),
  timingList: $("#timingList"),
  keyframeSection: $("#keyframeSection"),
  keyframeCount: $("#keyframeCount"),
  keyframeStrip: $("#keyframeStrip"),
  searchForm: $("#searchForm"),
  searchInput: $("#searchInput"),
  searchSummary: $("#searchSummary"),
  searchEmpty: $("#searchEmpty"),
  searchResultList: $("#searchResultList"),
  resetButton: $("#resetButton"),
  jsonDialog: $("#jsonDialog"),
  jsonOutput: $("#jsonOutput"),
  closeDialog: $("#closeDialog"),
  busyOverlay: $("#busyOverlay"),
  busyTitle: $("#busyTitle"),
  busyDetail: $("#busyDetail"),
  toast: $("#toast"),
};

function formatBytes(bytes = 0) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function setBusy(active, title = "正在分析", detail = "模型推理进行中") {
  state.busy = active;
  elements.busyOverlay.hidden = !active;
  elements.busyTitle.textContent = title;
  elements.busyDetail.textContent = detail;
  elements.analyze.disabled = active || !state.source;
}

let toastTimer;
function toast(message) {
  elements.toast.textContent = message;
  elements.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    elements.toast.hidden = true;
  }, 3200);
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.message || `请求失败 (${response.status})`);
  }
  return payload;
}

async function init() {
  try {
    const status = await request("/api/status");
    state.samples = status.samples;
    state.counts = status.counts;
    elements.topk.value = status.defaults.topk;
    elements.interval.value = status.defaults.interval_s;
    elements.frames.value = status.defaults.max_keyframes;
    elements.runtimeText.textContent = "CPU EP · READY";
    renderSamples();
    updateLibraryCount();
  } catch (error) {
    elements.runtimeText.textContent = "服务不可用";
    toast(error.message);
  }
}

function selectVariant(variant) {
  state.variant = variant;
  $$(".model-option").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.variant === variant);
  });
  elements.modelBadge.textContent = `${variant.toUpperCase()} · 512D`;
  updateLibraryCount();
  clearSearch();
}

function selectUpload(file) {
  if (!file) return;
  const type = file.type.startsWith("video/") ? "video" : "image";
  state.source = file;
  state.sourceType = type;
  $$(".sample-item").forEach((item) => item.classList.remove("is-selected"));
  elements.selectedFile.hidden = false;
  elements.fileKind.textContent = type === "video" ? "VID" : "IMG";
  elements.fileName.textContent = file.name;
  elements.fileMeta.textContent = `${formatBytes(file.size)} · ${file.type || "媒体文件"}`;
  elements.analyze.disabled = false;
}

function selectSample(sample) {
  state.source = sample;
  state.sourceType = sample.type;
  elements.fileInput.value = "";
  elements.selectedFile.hidden = false;
  elements.fileKind.textContent = sample.type === "video" ? "VID" : "IMG";
  elements.fileName.textContent = sample.name;
  elements.fileMeta.textContent = sample.path;
  elements.analyze.disabled = false;
  $$(".sample-item").forEach((item) => {
    item.classList.toggle("is-selected", item.dataset.path === sample.path);
  });
}

function clearSource() {
  state.source = null;
  state.sourceType = null;
  elements.fileInput.value = "";
  elements.selectedFile.hidden = true;
  elements.analyze.disabled = true;
  $$(".sample-item").forEach((item) => item.classList.remove("is-selected"));
}

function renderSamples() {
  const samples = state.samples.filter((sample) => sample.type === state.sampleFilter);
  elements.sampleGrid.innerHTML = samples
    .map(
      (sample) => `
        <button class="sample-item" data-path="${escapeHtml(sample.path)}" title="${escapeHtml(sample.name)}">
          ${
            sample.type === "video"
              ? `<video src="${sample.url}" preload="metadata" muted></video>`
              : `<img src="${sample.url}" alt="${escapeHtml(sample.name)}" loading="lazy" />`
          }
          <span>${sample.type === "video" ? "VIDEO" : "IMAGE"}</span>
        </button>
      `,
    )
    .join("");
  $$(".sample-item").forEach((button) => {
    button.addEventListener("click", () => {
      const sample = state.samples.find((item) => item.path === button.dataset.path);
      selectSample(sample);
    });
  });
}

async function analyze() {
  if (!state.source || state.busy) return;
  const isFile = state.source instanceof File;
  const detail = state.variant === "fp32" ? "FP32 首次加载约需 1 秒" : "INT8 首次加载约需 0.5 秒";
  setBusy(true, state.sourceType === "video" ? "正在抽取关键帧" : "正在编码图片", detail);
  try {
    let payload;
    const controls = {
      variant: state.variant,
      topk: Number(elements.topk.value),
      interval_s: Number(elements.interval.value),
      max_keyframes: Number(elements.frames.value),
    };
    if (isFile) {
      const body = new FormData();
      body.append("file", state.source);
      Object.entries(controls).forEach(([key, value]) => body.append(key, value));
      payload = await request("/api/analyze", { method: "POST", body });
    } else {
      payload = await request("/api/analyze-sample", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: state.source.path, ...controls }),
      });
    }
    state.result = payload;
    state.counts[state.variant] = payload.debug.library_count;
    renderResult(payload);
    updateLibraryCount();
    clearSearch();
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
}

function renderResult(result) {
  elements.emptyState.hidden = true;
  elements.resultContent.hidden = false;
  elements.rawButton.disabled = false;
  const name = result.media.display_name || result.media.path.split("/").pop();
  elements.resultTitle.textContent = name;
  elements.modelBadge.textContent = `${result.debug.variant.toUpperCase()} · ${result.embedding.dim}D`;
  elements.mediaFrame.innerHTML =
    result.type === "video"
      ? `<video src="${result.media.url}" controls preload="metadata"></video>`
      : `<img src="${result.media.url}" alt="${escapeHtml(name)}" />`;
  elements.mediaType.textContent = result.type === "video" ? "VIDEO" : "IMAGE";
  elements.mediaDimensions.textContent =
    result.type === "video"
      ? `${result.media.width}×${result.media.height} / ${result.media.duration_s.toFixed(1)}s`
      : `${result.media.width}×${result.media.height}`;
  elements.mediaId.textContent = result.media_id.slice(0, 12);

  const tags = result.tags.items;
  elements.tagCount.textContent = `${tags.length} TAGS`;
  const maxScore = Math.max(...tags.map((tag) => tag.score), 0.01);
  elements.tagList.innerHTML = tags
    .map(
      (tag) => `
        <div class="tag-row">
          <span class="tag-name" title="${escapeHtml(tag.category)}">${escapeHtml(tag.name)}</span>
          <span class="tag-bar"><i style="width:${Math.max(3, (tag.score / maxScore) * 100)}%"></i></span>
          <span class="tag-score">${tag.score.toFixed(3)}</span>
        </div>
      `,
    )
    .join("");

  elements.totalTime.textContent = `${result.timings_ms.total.toFixed(1)} ms`;
  const timingNames = {
    decode: "图像解码",
    probe: "视频探测",
    extract: "关键帧抽取",
    encode: "视觉编码",
    dedup: "相似帧去重",
    tags: "标签打分",
  };
  elements.timingList.innerHTML = Object.entries(result.timings_ms)
    .filter(([key]) => key !== "total")
    .map(
      ([key, value]) => `
        <div class="timing-row">
          <span>${timingNames[key] || key}</span>
          <strong>${Number(value).toFixed(2)} ms</strong>
        </div>
      `,
    )
    .join("");

  const frames = result.keyframes || [];
  elements.keyframeSection.hidden = !frames.length;
  elements.keyframeCount.textContent = `${frames.length} FRAMES`;
  elements.keyframeStrip.innerHTML = frames
    .map(
      (frame) => `
        <article class="keyframe-card">
          <img src="${frame.url}" alt="${frame.timestamp_s.toFixed(1)} 秒关键帧" loading="lazy" />
          <div class="keyframe-meta">
            <strong>${frame.timestamp_s.toFixed(1)} s</strong>
            <span>${frame.tags.slice(0, 3).map((tag) => escapeHtml(tag.name)).join(" · ")}</span>
          </div>
        </article>
      `,
    )
    .join("");
}

function updateLibraryCount() {
  const count = state.counts[state.variant] || 0;
  elements.libraryCount.textContent = `${count} 项已载入`;
  elements.searchSummary.textContent = count
    ? `${state.variant.toUpperCase()} · ${count} 项可检索`
    : "当前模型暂无媒体";
}

async function search(query) {
  if (!query.trim()) return;
  if (!(state.counts[state.variant] || 0)) {
    toast("请先分析至少一个媒体");
    return;
  }
  setBusy(true, "正在进行语义检索", query.trim());
  try {
    const payload = await request("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variant: state.variant, topk: 10 }),
    });
    renderSearch(payload);
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
}

function renderSearch(payload) {
  elements.searchEmpty.hidden = Boolean(payload.results.length);
  elements.searchSummary.textContent = `“${payload.query}” · ${payload.count} 个结果`;
  elements.searchResultList.innerHTML = payload.results
    .map(
      (item, index) => `
        <article class="search-card" style="animation-delay:${index * 35}ms">
          <img src="${item.type === "video" ? item.frame_url : item.url}" alt="${escapeHtml(item.name)}" />
          <div class="search-card-body">
            <div class="search-card-top">
              <strong>${escapeHtml(item.name)}</strong>
              <b>${item.score.toFixed(3)}</b>
            </div>
            <div class="search-card-meta">
              <span>${item.type.toUpperCase()}</span>
              ${item.type === "video" ? `<span>@ ${item.best_timestamp_s.toFixed(1)}s</span>` : ""}
            </div>
            <div class="search-card-tags">${item.tags.map((tag) => escapeHtml(tag.name)).join(" · ")}</div>
          </div>
        </article>
      `,
    )
    .join("");
}

function clearSearch() {
  elements.searchResultList.innerHTML = "";
  elements.searchEmpty.hidden = false;
  updateLibraryCount();
}

async function resetLibrary() {
  try {
    const payload = await request("/api/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ variant: state.variant }),
    });
    state.counts = payload.counts;
    clearSearch();
    toast(`${state.variant.toUpperCase()} 会话已清空`);
  } catch (error) {
    toast(error.message);
  }
}

$$(".model-option").forEach((button) => {
  button.addEventListener("click", () => selectVariant(button.dataset.variant));
});

$$(".sample-tab").forEach((button) => {
  button.addEventListener("click", () => {
    state.sampleFilter = button.dataset.filter;
    $$(".sample-tab").forEach((tab) => tab.classList.toggle("is-active", tab === button));
    renderSamples();
  });
});

elements.fileInput.addEventListener("change", () => selectUpload(elements.fileInput.files[0]));
elements.clearFile.addEventListener("click", clearSource);
elements.analyze.addEventListener("click", analyze);

["dragenter", "dragover"].forEach((eventName) => {
  elements.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    elements.dropZone.classList.add("is-over");
  });
});

["dragleave", "drop"].forEach((eventName) => {
  elements.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    elements.dropZone.classList.remove("is-over");
  });
});

elements.dropZone.addEventListener("drop", (event) => selectUpload(event.dataTransfer.files[0]));

elements.searchForm.addEventListener("submit", (event) => {
  event.preventDefault();
  search(elements.searchInput.value);
});

$("#queryPresets").addEventListener("click", (event) => {
  if (event.target.tagName !== "BUTTON") return;
  elements.searchInput.value = event.target.textContent;
  search(event.target.textContent);
});

elements.resetButton.addEventListener("click", resetLibrary);
elements.rawButton.addEventListener("click", () => {
  elements.jsonOutput.textContent = JSON.stringify(state.result, null, 2);
  elements.jsonDialog.showModal();
});
elements.closeDialog.addEventListener("click", () => elements.jsonDialog.close());

init();
