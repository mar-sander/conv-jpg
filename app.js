"use strict";

(() => {
  const maxFiles = 10;
  const element = (id) => document.getElementById(id);
  const picker = element("file-input");
  const choose = element("select-files");
  const dropZone = element("drop-zone");
  const status = element("status");
  const results = element("results");
  const list = element("file-list");
  const clear = element("clear-files");
  const convert = element("convert-files");
  const saveZip = element("save-zip");
  const template = element("row-template");
  const items = [];
  let inspecting = false;
  let converting = false;
  let zipUrl = "";
  let zipVersion = 0;

  function announce(message = "", warning = false) {
    status.textContent = message;
    status.classList.toggle("is-warning", warning);
  }

  function controls() {
    const ready = items.filter((item) => item.state === "ready").length;
    element("file-count").textContent = items.length;
    results.hidden = !items.length;
    choose.disabled = converting;
    clear.disabled = converting;
    convert.disabled = inspecting || converting || !ready;
    convert.hidden = !converting && !ready && items.some((item) => item.state === "done");
    element("convert-label").textContent = converting ? "変換しています…" : ready > 1 ? `${ready}枚をJPGに変換` : "JPGに変換";
    for (const item of items) item.remove.disabled = converting;
  }

  function discardZip() {
    zipVersion++;
    if (zipUrl) URL.revokeObjectURL(zipUrl);
    zipUrl = "";
    saveZip.hidden = true;
    saveZip.removeAttribute("href");
  }

  async function refreshZip() {
    discardZip();
    const files = items.filter((item) => item.state === "done");
    if (files.length < 2) return true;
    const version = zipVersion;
    try {
      const archive = await JpgConverter.zip(files);
      if (version !== zipVersion) return true;
      zipUrl = URL.createObjectURL(archive);
      saveZip.href = zipUrl;
      saveZip.hidden = false;
      return true;
    } catch {
      return version !== zipVersion;
    }
  }

  function remove(item, focusNext = false) {
    const index = items.indexOf(item);
    if (index < 0) return;
    items.splice(index, 1);
    for (const url of [item.thumbUrl, item.outputUrl]) {
      if (url) URL.revokeObjectURL(url);
    }
    item.row.remove();
    if (item.output) void refreshZip();
    controls();
    if (focusNext) (items[index]?.remove ?? items[index - 1]?.remove ?? choose).focus();
  }

  function makeItem(file) {
    const row = template.content.firstElementChild.cloneNode(true);
    row.querySelector(".file-name").textContent = file.name;
    const removeButton = row.querySelector(".remove-one");
    const save = row.querySelector(".save-one");
    removeButton.setAttribute("aria-label", `${file.name}を一覧から削除`);
    save.setAttribute("aria-label", `${file.name}をJPGで保存`);
    const item = {
      file, row, remove: removeButton, save, state: "waiting",
      data: row.querySelector(".file-data"),
      note: row.querySelector(".file-note"),
      error: row.querySelector(".file-error"),
    };
    removeButton.addEventListener("click", () => {
      if (converting) return;
      remove(item, true);
      announce(items.length ? "" : "一覧から画像を削除しました。");
    });
    item.data.textContent = "読み込み待ち";
    return item;
  }

  function showInfo(item, info) {
    const url = URL.createObjectURL(info.thumbnail);
    const thumb = new Image();
    thumb.src = url;
    thumb.alt = "";
    item.row.querySelector(".thumbnail").replaceChildren(thumb);
    item.thumbUrl = url;
    const size = document.createElement("span");
    size.className = "file-size";
    size.textContent = `${info.width.toLocaleString("ja-JP")} × ${info.height.toLocaleString("ja-JP")} px`;
    item.data.replaceChildren(size, " ／ " + JpgConverter.ratio(info.width, info.height));
    item.data.append(document.createElement("br"), "撮影日 " + (info.date || "記録なし"));
    if (info.note) {
      item.note.textContent = info.note;
      item.note.hidden = false;
    }
  }

  function showError(item, error) {
    item.state = "error";
    item.error.textContent = JpgConverter.explain(error);
    item.error.hidden = false;
  }

  async function inspectFiles() {
    if (inspecting) return;
    inspecting = true;
    controls();
    try {
      let item;
      while ((item = items.find((candidate) => candidate.state === "waiting"))) {
        item.state = "inspecting";
        item.data.textContent = "画像を読み込んでいます…";
        try {
          const info = await JpgConverter.inspect(item.file);
          if (!items.includes(item)) continue;
          item.info = info;
          item.state = "ready";
          showInfo(item, info);
        } catch (error) {
          if (!items.includes(item)) continue;
          item.data.textContent = "";
          showError(item, error);
        }
      }
    } finally {
      inspecting = false;
      controls();
    }
  }

  function addFiles(files) {
    if (converting || !files.length) return;
    const free = maxFiles - items.length;
    const incoming = Array.from(files).slice(0, free);
    for (const file of incoming) {
      const item = makeItem(file);
      items.push(item);
      list.append(item.row);
    }
    const overflow = files.length - incoming.length;
    if (overflow) {
      announce(`一度に選べるのは10枚までです。${overflow}枚は追加されませんでした。`, true);
    } else {
      announce(`${incoming.length}枚を追加しました。`);
    }
    controls();
    void inspectFiles();
  }

  function outputName(fileName, used) {
    const safe = fileName.replace(/\.[^.]+$/, "").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[ .]+$/, "");
    let base = Array.from(safe).slice(0, 140).join("") || "画像";
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = "_" + base;
    let name = base + ".jpg";
    for (let number = 2; used.has(name.toLowerCase()); number++) name = base + "-" + number + ".jpg";
    used.add(name.toLowerCase());
    return name;
  }

  async function convertFiles() {
    if (inspecting || converting) return;
    const batch = items.filter((item) => item.state === "ready");
    if (!batch.length) return;
    const used = new Set(items.filter((item) => item.name).map((item) => item.name.toLowerCase()));
    converting = true;
    controls();
    let done = 0;
    try {
      for (const item of batch) {
        announce(`${done + 1} / ${batch.length} 枚目を処理しています…`);
        try {
          item.output = await JpgConverter.convert(item.file, item.info);
          item.name = outputName(item.file.name, used);
          item.outputUrl = URL.createObjectURL(item.output);
          item.save.href = item.outputUrl;
          item.save.download = item.name;
          item.save.hidden = false;
          item.state = "done";
        } catch (error) {
          showError(item, error);
        }
        done++;
      }
      const zipReady = await refreshZip();
      const succeeded = batch.filter((item) => item.state === "done").length;
      const failed = batch.length - succeeded;
      let message = succeeded ? `${succeeded}枚を保存できます。` : "";
      if (failed) message += `${failed}枚を処理できませんでした。`;
      if (!zipReady) message += "ZIPを作成できませんでした。画像ごとに保存してください。";
      announce(message, failed > 0 || !zipReady);
    } finally {
      converting = false;
      controls();
    }
  }

  choose.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    addFiles(picker.files);
    picker.value = "";
  });
  clear.addEventListener("click", () => {
    discardZip();
    for (const item of [...items]) {
      item.output = null;
      remove(item);
    }
    choose.focus();
    announce("一覧から画像を削除しました。");
  });
  convert.addEventListener("click", convertFiles);

  let dragDepth = 0;
  function carriesFiles(event) {
    return Array.from(event.dataTransfer?.types ?? []).includes("Files");
  }
  document.addEventListener("dragover", (event) => {
    if (carriesFiles(event)) event.preventDefault();
  });
  document.addEventListener("drop", (event) => {
    if (carriesFiles(event)) event.preventDefault();
  });
  dropZone.addEventListener("dragenter", (event) => {
    if (!carriesFiles(event) || converting) return;
    dragDepth++;
    dropZone.classList.add("is-dragging");
  });
  dropZone.addEventListener("dragleave", () => {
    if (dragDepth > 0) dragDepth--;
    if (!dragDepth) dropZone.classList.remove("is-dragging");
  });
  dropZone.addEventListener("drop", (event) => {
    dragDepth = 0;
    dropZone.classList.remove("is-dragging");
    if (event.dataTransfer?.files.length) addFiles(event.dataTransfer.files);
  });
})();
