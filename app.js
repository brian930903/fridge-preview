const byId = (id) => document.getElementById(id);

const video = byId('video');
const empty = byId('empty');
const statusBox = byId('statusBox');
const msg = byId('status');
const transcriptEl = byId('transcript');
const btnStart = byId('start');
const btnStop = byId('stop');
const btnLive = byId('liveToggle');
const btnScanNow = byId('scanNow');
const btnAudio = byId('audioToggle');
const canvas = byId('captureCanvas');
const ctx = canvas.getContext('2d');

const addForm = byId('addForm');
const addNameInput = byId('addName');

const listEl = byId('ingredientList');
const emptyListEl = byId('emptyList');
const itemCountEl = byId('itemCount');
const btnCopy = byId('copyBtn');
const btnClear = byId('clearBtn');

const STORAGE_KEY = 'fridge_ingredients_v1';
const FRAME_INTERVAL_MS = 1000;
const MAX_CAPTURE_DIM = 640;

let stream = null;
let cameraVersion = 0;
let liveWs = null;
let liveReady = false;
let frameTimer = null;
let sentFirstScan = false;
let audioEnabled = true;
let outputAudioCtx = null;
let nextPlayTime = 0;
let activeSources = [];
let transcriptBuffer = '';

let items = loadItems();

function createId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function loadItems() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry) => entry && typeof entry.name === 'string' && entry.name.trim())
      .slice(0, 120)
      .map((entry) => ({
        id: typeof entry.id === 'string' ? entry.id : createId(),
        expiry: validDate(entry.expiry) ? entry.expiry : '',
        name: entry.name.trim().slice(0, 40),
        quantity: typeof entry.quantity === 'string' ? entry.quantity.trim().slice(0, 40) : '',
        unitOverride: typeof entry.unitOverride === 'string' ? entry.unitOverride.slice(0, 6) : '',
        source: entry.source === 'manual' ? 'manual' : 'ai',
      }));
  } catch {
    return [];
  }
}

function saveItems() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    byId('notice').textContent = '儲存失敗，請確認瀏覽器儲存空間。';
  }
}

function setStatus(text, isError = false) {
  msg.textContent = text;
  statusBox.classList.toggle('error', Boolean(isError));
}

function setTranscript(text) {
  if (text && text.trim()) {
    transcriptEl.textContent = text.trim();
    transcriptEl.hidden = false;
  } else {
    transcriptEl.textContent = '';
    transcriptEl.hidden = true;
  }
}

function normalizeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

function ensureAudioContext() {
  if (!outputAudioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    outputAudioCtx = new AudioCtx({ sampleRate: 24000 });
  }
  if (outputAudioCtx.state === 'suspended') {
    outputAudioCtx.resume().catch(() => {});
  }
  return outputAudioCtx;
}

function stopAudioPlayback() {
  for (const src of activeSources) {
    try {
      src.stop();
    } catch {
      // Ignore already stopped source nodes.
    }
  }
  activeSources = [];
  if (outputAudioCtx) {
    nextPlayTime = outputAudioCtx.currentTime;
  } else {
    nextPlayTime = 0;
  }
}

function playPcm24k(base64Data) {
  if (!audioEnabled || typeof base64Data !== 'string') return;
  const audioCtx = ensureAudioContext();
  if (!audioCtx) return;

  try {
    const binary = atob(base64Data);
    const byteLength = binary.length - (binary.length % 2);
    if (byteLength <= 0) return;

    const bytes = new Uint8Array(byteLength);
    for (let i = 0; i < byteLength; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    const sampleCount = byteLength / 2;
    const audioBuffer = audioCtx.createBuffer(1, sampleCount, 24000);
    const channelData = audioBuffer.getChannelData(0);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < sampleCount; i++) {
      channelData[i] = view.getInt16(i * 2, true) / 32768;
    }

    const source = audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(audioCtx.destination);

    const now = audioCtx.currentTime;
    if (nextPlayTime < now) {
      nextPlayTime = now + 0.02;
    }
    source.start(nextPlayTime);
    nextPlayTime += audioBuffer.duration;
    activeSources.push(source);

    source.onended = () => {
      activeSources = activeSources.filter((node) => node !== source);
    };
  } catch {
    // Ignore malformed audio chunk.
  }
}

function captureAndSendFrame() {
  if (!liveWs || liveWs.readyState !== WebSocket.OPEN || !liveReady) return false;
  if (!stream || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;

  const scale = Math.min(1, MAX_CAPTURE_DIM / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;

  ctx.drawImage(video, 0, 0, width, height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return false;
  const base64 = dataUrl.slice(commaIdx + 1);

  liveWs.send(
    JSON.stringify({
      type: 'frame',
      mimeType: 'image/jpeg',
      data: base64,
    }),
  );
  return true;
}

function startFrameLoop() {
  stopFrameLoop();
  const sent = captureAndSendFrame();
  if (sent && !sentFirstScan && liveWs && liveWs.readyState === WebSocket.OPEN) {
    sentFirstScan = true;
    liveWs.send(JSON.stringify({ type: 'scan_now' }));
  }
  frameTimer = setInterval(() => {
    const ok = captureAndSendFrame();
    if (ok && !sentFirstScan && liveWs && liveWs.readyState === WebSocket.OPEN) {
      sentFirstScan = true;
      liveWs.send(JSON.stringify({ type: 'scan_now' }));
    }
  }, FRAME_INTERVAL_MS);
}

function stopFrameLoop() {
  if (frameTimer) {
    clearInterval(frameTimer);
    frameTimer = null;
  }
}

function updateLiveButtons() {
  const hasLive = Boolean(
    liveWs && (liveWs.readyState === WebSocket.OPEN || liveWs.readyState === WebSocket.CONNECTING),
  );
  btnLive.disabled = !stream;
  btnLive.classList.toggle('active', hasLive);
  btnLive.textContent = hasLive ? '停止辨識' : scanBatchId ? '開始掃日期' : '開始即時辨識';
  btnScanNow.disabled = !(stream && hasLive && liveReady);
}

function stopLive(statusMessage) {
  stopFrameLoop();
  stopAudioPlayback();
  liveReady = false;
  sentFirstScan = false;
  transcriptBuffer = '';

  const ws = liveWs;
  liveWs = null;
  if (ws) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'stop' }));
      }
      ws.close();
    } catch {
      // Ignore close errors.
    }
  }

  updateLiveButtons();
  if (statusMessage) {
    setStatus(statusMessage, false);
  }
}

function startLive() {
  if (!stream) {
    setStatus('請先開啟相機，再開始即時辨識。', false);
    return;
  }
  if (liveWs) {
    stopLive('已停止即時辨識。');
    return;
  }

  if (scanBatchId) {
    scanDate();
    return;
  }
  if (audioEnabled) ensureAudioContext();

  const wsProtocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = wsProtocol + '//' + location.host + '/api/live';
  transcriptBuffer = '';
  sentFirstScan = false;
  liveReady = false;
  setTranscript('');
  setStatus('正在連線至 Gemini Live…', false);

  const ws = new WebSocket(wsUrl);
  liveWs = ws;
  updateLiveButtons();

  ws.onopen = () => {
    if (liveWs !== ws) return;
    updateLiveButtons();
  };

  ws.onmessage = (event) => {
    if (liveWs !== ws) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }

    if (payload.type === 'status') {
      if (payload.state === 'ready') {
        liveReady = true;
        updateLiveButtons();
        startFrameLoop();
        setStatus(payload.message || 'Gemini Live 已連線，正在即時辨識…', false);
      } else if (payload.state === 'closed') {
        stopLive(payload.message || 'Gemini Live 連線已結束。');
      } else if (payload.message) {
        setStatus(payload.message, false);
      }
      return;
    }

    if (payload.type === 'ingredients') {
      const incoming = Array.isArray(payload.items) ? payload.items : [];
      const added = mergeDetectedIngredients(incoming);
      if (payload.summary) {
        setTranscript(payload.summary);
      }
      if (added > 0) {
        setStatus('已新增 ' + added + ' 項辨識食材至清單。', false);
      } else if (incoming.length > 0) {
        setStatus('已更新辨識結果（共辨識到 ' + incoming.length + ' 項）。', false);
      } else {
        setStatus('目前畫面未辨識到清楚的食材，可移動鏡頭或點擊立即辨識。', false);
      }
      return;
    }

    if (payload.type === 'transcript' && payload.text) {
      transcriptBuffer += payload.text;
      if (transcriptBuffer.length > 240) {
        transcriptBuffer = transcriptBuffer.slice(-240);
      }
      setTranscript(transcriptBuffer);
      return;
    }

    if (payload.type === 'turn_complete') {
      transcriptBuffer = '';
      return;
    }

    if (payload.type === 'audio' && payload.data) {
      playPcm24k(payload.data);
      return;
    }

    if (payload.type === 'interrupted') {
      stopAudioPlayback();
      return;
    }

    if (payload.type === 'error') {
      const errorMessage = payload.message || 'Gemini Live 辨識發生錯誤。';
      stopLive();
      setStatus(errorMessage, true);
    }
  };

  ws.onerror = () => {
    if (liveWs !== ws) return;
    stopLive();
    setStatus('無法建立即時辨識連線，請稍後再試。', true);
  };

  ws.onclose = () => {
    if (liveWs !== ws) return;
    stopLive('已停止即時辨識。');
  };
}

function closeCamera(message = '相機已關閉。') {
  cancelScan();
  cameraVersion++;
  stopLive();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
  video.hidden = true;
  empty.hidden = false;
  btnStart.disabled = false;
  btnStop.disabled = true;
  updateLiveButtons();
  setTranscript('');
  setStatus(message, false);
}

btnStart.onclick = async () => {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus('請使用 HTTPS 網址及支援相機的瀏覽器。', true);
    return;
  }
  const current = ++cameraVersion;
  btnStart.disabled = true;
  btnStop.disabled = false;
  setStatus('正在開啟相機…', false);
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 960 }, facingMode: { ideal: 'environment' } },
      audio: false,
    });
    if (current !== cameraVersion) {
      s.getTracks().forEach((t) => t.stop());
      return;
    }
    stream = s;
    video.srcObject = s;
    video.hidden = false;
    empty.hidden = true;
    updateLiveButtons();
    if (scanBatchId) {
      scanDate();
      return;
    }
    setStatus('相機已開啟，點擊「開始即時辨識」即可辨識食材。', false);
  } catch (e) {
    if (current === cameraVersion) {
      closeCamera(
        e.name === 'NotAllowedError'
          ? '相機權限遭拒，請在瀏覽器設定中允許。'
          : '無法開啟相機，請檢查裝置和權限。',
      );
    }
  }
};

btnStop.onclick = () => closeCamera();
btnLive.onclick = () => startLive();

btnScanNow.onclick = () => {
  if (!liveWs || liveWs.readyState !== WebSocket.OPEN || !liveReady) return;
  captureAndSendFrame();
  liveWs.send(JSON.stringify({ type: 'scan_now' }));
  setStatus('已送出立即辨識請求…', false);
};

btnAudio.onclick = () => {
  audioEnabled = !audioEnabled;
  btnAudio.setAttribute('aria-pressed', String(audioEnabled));
  btnAudio.textContent = audioEnabled ? '語音提示：開' : '語音提示：關';
  if (!audioEnabled) {
    stopAudioPlayback();
  } else {
    ensureAudioContext();
  }
};

let scanBatchId = '';
const pending = new Map();
const today = () => {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
};
function validDate(s) {
  return (
    /^20\d\d-\d\d-\d\d$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s
  );
}
function days(i) {
  return validDate(i.expiry) ? (Date.parse(i.expiry) - Date.parse(today())) / 86400000 : Infinity;
}
function soon(i) {
  return days(i) >= 0 && days(i) <= 3;
}
function usable() {
  return items.filter((i) => days(i) >= 0);
}
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function button(text, fn, cls) {
  const b = el('button', text, cls);
  b.type = 'button';
  b.onclick = fn;
  return b;
}
function openPage(id, batchId = '') {
  scanBatchId = batchId;
  if (id !== 'scan') closeCamera();
  for (const section of document.querySelectorAll('main>section')) section.hidden = section.id !== id;
  for (const b of document.querySelectorAll('nav button'))
    b.setAttribute('aria-pressed', String(b.dataset.page === id));
  byId('notice').textContent = '';
  if (id === 'menu') renderRecipes();
  if (id === 'fridge') renderList();
  if (id === 'scan') mode();
  window.scrollTo(0, 0);
}
for (const b of document.querySelectorAll('nav button')) b.onclick = () => openPage(b.dataset.page);
byId('toMenu').onclick = () => openPage('menu');
byId('toScan').onclick = () => {
  openPage('scan');
};
function save() {
  saveItems();
  renderList();
}
// Match specific items before general groups, e.g. 高麗菜 before 菜.
const unitRules = [
  [/豆腐乳|果醬|花生醬/, '罐'],
  [/豆腐|豆花|優格|奶酪|布丁|盒裝|雞蛋盒/, '盒'],
  [/蛋糕|牛排|豬排|雞排|雞胸|魚排|魚肉|鮭魚片|薑塊|生薑|老薑|奶油乳酪/, '塊'],
  [/蛋餅皮|吐司|土司|火腿|培根|肉片|起司片|乳酪片|魚片|海苔/, '片'],
  [/蛋液|麵粉|太白粉|砂糖|鹽|絞肉|肉絲|肉末|肉丁|雞肉|牛肉|豬肉|羊肉|蝦仁|乾麵|白米|糙米|燕麥/, '克'],
  [/牛奶|鮮奶|豆漿|果汁|醬油|食用油|橄欖油|鮮乳|優酪乳|飲料|醋/, '瓶'],
  [/罐頭|鮪魚罐|啤酒/, '罐'],
  [
    /高麗菜|包心菜|捲心菜|甘藍|西蘭花|球萵苣|蛋$|蛋黃|蛋白|番茄|蕃茄|西紅柿|洋蔥|馬鈴薯|蒜頭|蘋果|橘子|柳丁|檸檬|奇異果|酪梨|西瓜|鳳梨|芒果|水蜜桃|桃子|梨子|南瓜/,
    '顆',
  ],
  [/蒜瓣|大蒜/, '瓣'],
  [/金針菇|鴻喜菇|雪白菇|豆芽|冷凍蔬菜|泡麵|餃子皮/, '包'],
  [/香菇|蘑菇|木耳|菇/, '朵'],
  [/蘿蔔|胡蘿蔔|玉米|香蕉|茄子|牛蒡|芹菜梗|蘆筍|香腸|熱狗/, '根'],
  [/小黃瓜|大黃瓜|絲瓜|苦瓜|櫛瓜|地瓜|魚$/, '條'],
  [/麵包|饅頭|包子/, '個'],
  [/青椒|甜椒|彩椒|辣椒/, '顆'],
  [/雞腿|雞翅|蝦$|蟹$|鴨$|雞$/, '隻'],
  [/白飯|米飯|剩飯|粥$/, '碗'],
  [/水餃|餛飩|丸子|草莓|葡萄/, '顆'],
  [/菜|蔥|韭黃|青江|萵苣|地瓜葉|菠菜|香芹|茼蒿|九層塔|芫荽|青蒜|豆苗|油麥|空心|龍鬚|小松|羅勒/, '把'],
];
function unitFor(name) {
  const clean = normalizeName(name).normalize('NFKC');
  return clean ? unitRules.find(([rule]) => rule.test(clean))?.[1] || '份' : '';
}
const amountPattern = /^(?:約|剩)?\s*(?:\d+(?:[./]\d+)?|[零一二兩三四五六七八九十百半]+|[０-９]+)$/;
function splitQuantity(name, quantity, override) {
  const unit = override || unitFor(name);
  const match = quantity.match(
    /^(.+?)\s*(公斤|公克|毫升|公升|台斤|kg|ml|g|顆|個|粒|支|把|根|條|份|杯|塊|片|克|瓶|罐|盒|包|袋|斤|隻|尾|碗|朵|瓣|串|枝|盒裝)$/i,
  );
  if (match && amountPattern.test(match[1])) return { amount: match[1], unit: match[2] };
  if (override && quantity.endsWith(' ' + override))
    return { amount: quantity.slice(0, -1 - override.length), unit };
  return { amount: quantity, unit };
}
function withUnit(value, unit) {
  const amount = value.trim();
  return amountPattern.test(amount) && unit && amount.length + 1 + unit.length <= 40
    ? amount + ' ' + unit
    : amount;
}
// Keep the stored quantity readable by old clients, the clipboard and Gemini.
function quantityField(nameInput, item) {
  const box = el('div', null, 'qty');
  const amountLabel = el('label', '數量／備註'),
    unitLabel = el('label', '單位');
  const amount = el('input'),
    unit = el('input');
  amount.type = unit.type = 'text';
  amount.maxLength = 40;
  unit.maxLength = 6;
  amount.placeholder = '數量';
  unit.placeholder = '自動';
  if (!item) {
    amount.id = 'addQty';
    unit.id = 'addUnit';
  }
  const initial = splitQuantity(nameInput.value, item?.quantity || '', item?.unitOverride);
  amount.value = initial.amount;
  unit.value = initial.unit;
  let manual = !!item?.unitOverride || initial.unit !== unitFor(nameInput.value);
  function refresh() {
    if (!manual) unit.value = unitFor(nameInput.value);
    unit.disabled = !!amount.value.trim() && !amountPattern.test(amount.value.trim());
    if (unit.disabled) {
      unit.value = '';
      unit.placeholder = '—';
    } else unit.placeholder = '自動';
  }
  function read() {
    const choice = unit.disabled ? '' : unit.value.trim() || unitFor(nameInput.value);
    return { quantity: withUnit(amount.value, choice), unitOverride: manual ? choice : '' };
  }
  function saveQuantity() {
    if (!item) return;
    Object.assign(item, read(), { source: 'manual' });
    saveItems();
  }
  unit.oninput = () => {
    manual = !!unit.value.trim();
  };
  unit.onchange = () => {
    refresh();
    saveQuantity();
  };
  amount.oninput = () => {
    if (unit.disabled) manual = false;
    refresh();
  };
  amount.onchange = () => {
    const parsed = splitQuantity(nameInput.value, amount.value.trim());
    if (parsed.amount !== amount.value.trim()) {
      amount.value = parsed.amount;
      unit.value = parsed.unit;
      manual = true;
    }
    refresh();
    saveQuantity();
  };
  nameInput.addEventListener('input', refresh);
  nameInput.addEventListener('change', () => {
    refresh();
    saveQuantity();
  });
  refresh();
  amountLabel.append(amount);
  unitLabel.append(unit);
  box.append(amountLabel, unitLabel);
  return {
    box,
    read,
    reset() {
      manual = false;
      refresh();
    },
  };
}
const newQuantity = quantityField(addNameInput);
byId('quantitySlot').replaceWith(newQuantity.box);

function inputFor(i, key, title) {
  const label = el('label', title),
    input = el('input');
  input.type = key === 'expiry' ? 'date' : 'text';
  if (input.type === 'date') {
    input.min = '2000-01-01';
    input.max = '2099-12-31';
  } else input.maxLength = 40;
  input.value = i[key] || '';
  input.onchange = () => {
    if (!input.validity.valid || (key === 'name' && !input.value.trim())) {
      input.value = i[key];
      return;
    }
    i[key] = input.value.trim();
    i.source = 'manual';
    pending.delete(i.id);
    saveItems();
    if (key === 'expiry') renderList();
    else {
      renderRecipes();
    }
  };
  label.append(input);
  return label;
}
function updateStats() {
  const expired = items.length - usable().length;
  byId('stats').textContent =
    items.length + ' 批食材 · ' + items.filter(soon).length + ' 批即期 · ' + expired + ' 批過期';
}
function renderList() {
  updateStats();
  itemCountEl.textContent = '（' + items.length + ' 批）';
  btnCopy.disabled = btnClear.disabled = !items.length;
  emptyListEl.hidden = !!items.length;
  listEl.replaceChildren();
  const sorted = [...items].sort((a, b) => Number(days(a) < 0) - Number(days(b) < 0) || days(a) - days(b));
  for (const i of sorted) {
    const row = el('li', null, 'batch'),
      d = days(i);
    const badge =
      d === Infinity
        ? ['未設定', 'none']
        : d < 0
          ? ['已過期 · 不列入推薦', 'expired']
          : d === 0
            ? ['今天到期', 'urgent']
            : ['剩 ' + d + ' 天', d === 1 ? 'urgent' : d <= 3 ? 'soon' : ''];
    const bar = el('div', null, 'bar');
    bar.append(
      el('span', badge[0], 'pill ' + badge[1]),
      el('small', i.source === 'ai' ? '鏡頭辨識' : '手動紀錄'),
    );
    const actions = el('div', null, 'actions');
    const remove = button(
      '刪除',
      () => {
        items = items.filter((x) => x !== i);
        pending.delete(i.id);
        save();
      },
      'link red',
    );
    remove.setAttribute('aria-label', '刪除 ' + i.name);
    actions.append(
      button('掃日期', () => {
        openPage('scan', i.id);
        btnStart.click();
      }),
      remove,
    );
    const nameField = inputFor(i, 'name', '食材名稱');
    nameField.addEventListener('change', () => remove.setAttribute('aria-label', '刪除 ' + i.name));
    row.append(
      bar,
      nameField,
      quantityField(nameField.querySelector('input'), i).box,
      inputFor(i, 'expiry', '有效日期'),
      actions,
    );
    if (i.expiry)
      bar.append(
        button(
          '移除日期',
          () => {
            i.expiry = '';
            pending.delete(i.id);
            save();
          },
          'link',
        ),
      );
    listEl.append(row);
  }
  showCandidates();
  renderRecipes();
}
function addBatch(name, quantity = '', expiry = '', source = 'manual') {
  if (items.length >= 120) {
    byId('notice').textContent = '已達 120 批，請先整理清單。';
    return;
  }
  const i = { id: createId(), name, quantity: withUnit(quantity, unitFor(name)), expiry, source };
  items.push(i);
  return i;
}
addForm.onsubmit = (e) => {
  e.preventDefault();
  if (!addNameInput.value.trim()) return;
  const { quantity, unitOverride } = newQuantity.read();
  const batch = addBatch(addNameInput.value.trim(), quantity, byId('addDate').value);
  if (batch) {
    batch.unitOverride = unitOverride;
    addForm.reset();
    newQuantity.reset();
    save();
    addNameInput.focus();
  }
};
byId('demo').onclick = () => {
  addBatch('番茄', '2 顆');
  addBatch('雞蛋', '3 顆');
  save();
};
btnClear.onclick = () => {
  if (confirm('確定清空所有食材與日期？')) {
    items = [];
    pending.clear();
    save();
  }
};
btnCopy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(
      items.map((i) => [i.name, i.quantity, i.expiry].filter(Boolean).join(' ')).join('\n'),
    );
    byId('notice').textContent = '已複製食材清單。';
  } catch {
    byId('notice').textContent = '無法複製，請確認剪貼簿權限。';
  }
};
function mergeDetectedIngredients(incoming) {
  let added = 0;
  for (const raw of incoming) {
    if (!raw?.name?.trim()) continue;
    const matches = items.filter((i) => normalizeName(i.name) === normalizeName(raw.name));
    if (matches.some((i) => raw.expiry && i.expiry === raw.expiry)) continue;
    let i = matches.find((i) => !i.expiry) || matches[0];
    if (!i) {
      i = addBatch(raw.name, raw.quantity || '', '', 'ai');
      if (i) added++;
    } else if (matches.length === 1 && i.source === 'ai' && !i.expiry && raw.quantity)
      i.quantity = withUnit(raw.quantity, unitFor(i.name));
    if (i && validDate(raw.expiry) && !pending.has(i.id))
      pending.set(i.id, { date: raw.expiry, label: raw.label, split: !!i.expiry, quantity: raw.quantity });
  }
  saveItems();
  renderRecipes();
  showCandidates();
  updateStats();
  return added;
}
function showCandidates() {
  const box = byId('pending');
  if (
    box.children.length === pending.size &&
    [...box.children].every((card) => pending.get(card.dataset.id) === card.candidate)
  )
    return;
  box.replaceChildren();
  for (const [id, c] of pending) {
    const i = items.find((x) => x.id === id);
    if (!i) continue;
    const card = el('div');
    card.dataset.id = id;
    card.candidate = c;
    card.append(
      el('strong', '請核對 ' + i.name + ' ' + i.quantity + ' 的有效日期'),
      el('p', '包裝辨識文字：' + c.label),
    );
    const date = el('input');
    date.type = 'date';
    date.value = c.edited ?? c.date;
    date.oninput = () => {
      c.edited = date.value;
    };
    date.setAttribute('aria-label', '確認有效日期');
    const commit = (split) => {
      if (!validDate(date.value)) {
        date.setCustomValidity('請輸入有效日期');
        date.reportValidity();
        date.setCustomValidity('');
        return;
      }
      if (split) {
        if (!addBatch(i.name, c.quantity || '', date.value, 'ai')) return;
      } else i.expiry = date.value;
      pending.delete(id);
      save();
      setStatus('已保存 ' + i.name + ' 的有效日期。');
    };
    card.append(
      date,
      button(c.split ? '另存新批次' : '確認日期', () => commit(c.split), 'primary'),
    );
    if (i.expiry)
      card.append(button(c.split ? '更新原批次 ' + i.expiry : '另存新批次', () => commit(!c.split), 'link'));
    card.append(
      button(
        '略過',
        () => {
          pending.delete(id);
          showCandidates();
        },
        'link',
      ),
    );
    box.append(card);
  }
}
async function post(path, data, signal) {
  const response = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw Error(result?.error || '服務暫時無法使用，請稍後重試。');
  return result;
}
let dateRequest;
function cancelScan() {
  dateRequest?.abort();
  dateRequest = null;
  byId('liveToggle').classList.remove('active');
}
function mode() {
  stopLive();
  cancelScan();
  setTranscript('');
  btnScanNow.hidden = btnAudio.hidden = !!scanBatchId;
  btnLive.textContent = scanBatchId ? '開始掃日期' : '開始即時辨識';
  byId('guide').textContent = scanBatchId
    ? '正在掃描「' +
      items.find((i) => i.id === scanBatchId)?.name +
      '」。讓「有效期限」與日期一起入鏡，停穩並避開反光。自動讀取最多 3 次，不用拍照。'
    : '開啟相機後按「開始即時辨識」。請將食材及包裝上的有效日期對準鏡頭。';
  setStatus(stream ? '相機已開啟。' : '請開啟相機並允許瀏覽器使用鏡頭。');
}
async function scanDate() {
  if (dateRequest) {
    cancelScan();
    mode();
    return;
  }
  const item = items.find((i) => i.id === scanBatchId);
  if (!item || !stream) return;
  const ctrl = (dateRequest = new AbortController());
  btnLive.textContent = '停止掃描';
  btnLive.classList.add('active');
  try {
    for (let n = 1; n <= 3; n++) {
      setStatus('請對準有效日期，正在讀取（' + n + '/3）…');
      await new Promise((resolve) => setTimeout(resolve, 1800));
      if (ctrl.signal.aborted) return;
      if (!video.videoWidth || video.readyState < 2) continue;
      const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = video.videoWidth * scale;
      canvas.height = video.videoHeight * scale;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      let image = canvas.toDataURL('image/jpeg', 0.84).split(',')[1];
      if (image.length > 1000000) image = canvas.toDataURL('image/jpeg', 0.58).split(',')[1];
      const data = await post('date', { image }, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (validDate(data.date)) {
        pending.set(item.id, { ...data, split: false });
        showCandidates();
        closeCamera('讀取完成，請核對下方日期。');
        byId('pending').scrollIntoView({ block: 'center' });
        return;
      }
      if (n === 3 && ['製造日期', '最佳賞味期限'].includes(data.kind)) {
        closeCamera('讀到' + data.kind + '，未當作有效日期。請對準有效日期再掃描或手動設定。');
        return;
      }
    }
    closeCamera('未讀到清楚的有效日期，請調整角度重試或手動設定。');
  } catch (e) {
    if (!ctrl.signal.aborted) {
      closeCamera();
      setStatus(e.message, true);
    }
  }
}

const aiKey = 'fridge_recipes_v2';
let generated = [];
try {
  const saved = JSON.parse(localStorage.getItem(aiKey));
  if (Array.isArray(saved))
    generated = saved.filter(
      (r) =>
        r?.title &&
        Array.isArray(r.ingredients) &&
        Array.isArray(r.steps) &&
        r.ingredients.every((i) => i?.name && i.amount),
    );
} catch {}
const aiButton = byId('generate');
let loading = false;
const selected = new Set();
const categories = ['主食', '配菜', '湯品'];
const tags = [
  '全部',
  '可直接製作',
  '缺少食材',
  '優先消耗',
  '15 分鐘內',
  '簡單料理',
  ...categories,
  'AI 推薦',
];
const recipesByTitle = new Map(base.map((r) => [r.title, r]));
const search = byId('dishSearch');
const pageSize = 16;
const limits = [pageSize, pageSize];
let browsing = false;
byId('allMode').textContent = '內建食譜 · ' + base.length + ' 道';
function resetResults() {
  limits.fill(pageSize);
  renderRecipes();
}
function setScope(all) {
  browsing = all;
  selected.clear();
  search.value = '';
  resetResults();
}
byId('stockMode').onclick = () => setScope(false);
byId('allMode').onclick = () => setScope(true);
search.oninput = resetResults;
function canonical(s) {
  const n = normalizeName(s);
  return aliases.get(n) || n;
}
function matchesTag(r, tag) {
  switch (tag) {
    case '可直接製作':
      return !r.need.length;
    case '缺少食材':
      return !!r.need.length;
    case '優先消耗':
      return !!r.priority.length;
    case '15 分鐘內':
      return r.minutes <= 15;
    case '簡單料理':
      return r.difficulty === '簡單';
    case 'AI 推薦':
      return r.ai;
    default:
      return r.category === tag;
  }
}
for (const label of tags) {
  const b = button(label, () => {
    if (label === '全部') selected.clear();
    else if (selected.has(label)) selected.delete(label);
    else {
      for (const group of [categories, ['可直接製作', '缺少食材']])
        if (group.includes(label)) group.forEach((t) => selected.delete(t));
      selected.add(label);
    }
    resetResults();
  });
  byId('filters').append(b);
}
// The list already merges built-in and generated recipes by title.
const removedKey = 'fridge_removed_recipes_v1';
const removed = new Set();
try {
  const titles = JSON.parse(localStorage.getItem(removedKey));
  if (Array.isArray(titles)) for (const title of titles) if (typeof title === 'string') removed.add(title);
} catch {}
function changeRemoved(title, remove) {
  if (remove) removed.add(title);
  else removed.delete(title);
  const message = byId('aiStatus');
  message.textContent = remove
    ? '已刪除「' + title + '」。可在清單底部還原。'
    : '已還原「' + title + '」，將依食材及篩選條件顯示。';
  try {
    localStorage.setItem(removedKey, JSON.stringify([...removed]));
  } catch {
    message.textContent += ' 變更僅保留於本頁。';
  }
  renderRecipes();
}
function renderRemoved() {
  const panel = byId('removed');
  panel.hidden = !removed.size;
  panel.querySelector('summary').textContent = '已刪除的食譜（' + removed.size + '）';
  const list = panel.querySelector('ul');
  list.replaceChildren();
  for (const title of [...removed].reverse()) {
    const row = el('li', null, 'bar');
    const restore = button('還原', () => changeRemoved(title, false), 'link');
    restore.setAttribute('aria-label', '還原食譜 ' + title);
    row.append(el('span', title), restore);
    list.append(row);
  }
}

function findRecipes(stock) {
  const have = new Set(stock.map((i) => canonical(i.name)));
  const priority = new Set(stock.filter(soon).map((i) => canonical(i.name)));
  const all = new Map();
  for (const r of browsing ? [] : generated) {
    all.set(r.title, {
      ...r,
      ai: true,
      names: r.ingredients.map((i) => i.name),
      amounts: r.ingredients.map((i) => i.name + ' ' + i.amount).join('、'),
    });
  }
  for (const r of base)
    if (!all.has(r.title) || !all.get(r.title).names.some((n) => have.has(canonical(n)))) all.set(r.title, r);
  const term = normalizeName(search.value),
    ingredient = canonical(term);
  return [...all.values()]
    .filter(
      (r) =>
        !term ||
        normalizeName(r.title).includes(term) ||
        r.names.some((n) => normalizeName(n).includes(term) || canonical(n).includes(ingredient)),
    )
    .filter((r) => !removed.has(r.title))
    .map((r) => ({
      ...r,
      have: r.names.filter((n) => have.has(canonical(n))),
      priority: r.names.filter((n) => priority.has(canonical(n))),
      need: r.names.filter((n) => !have.has(canonical(n))),
    }))
    .filter((r) => (browsing || r.have.length) && [...selected].every((t) => matchesTag(r, t)))
    .sort(
      (a, b) =>
        a.need.length - b.need.length ||
        b.priority.length - a.priority.length ||
        b.have.length - a.have.length ||
        a.minutes - b.minutes,
    );
}
function recipeRow(r, showStock) {
  const row = el('details');
  row.dataset.title = r.title;
  const heading = el('summary');
  const percent = Math.round((100 * r.have.length) / r.names.length);
  if (showStock) heading.append(el('span', percent + '%', 'pill ' + (r.need.length ? 'soon' : '')));
  heading.append(
    (r.ai ? '✦ AI · ' : '') + r.title,
    el('small', [r.minutes + ' 分鐘', r.servings + ' 人份', r.difficulty, r.category].join(' · ')),
    el(
      'small',
      showStock
        ? r.have.length
          ? '已有 ' + r.have.join('、')
          : '主料尚未加入冰箱'
        : '主料 · ' + r.names.join('、'),
    ),
  );

  if (r.priority.length) heading.append(el('small', '優先消耗 ' + r.priority.join('、'), 'red'));
  if (showStock && r.need.length)
    heading.append(el('small', '缺 ' + r.need.length + ' 項：' + r.need.join('、'), 'red'));
  const steps = el('ol');
  for (const step of r.steps) steps.append(el('li', step));
  row.append(heading, el('p', '主料用量：' + r.amounts), el('p', '調味與用水：' + r.seasoning), steps);
  function link(text, url) {
    const a = el('a', text + ' ↗');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    row.append(a);
  }
  const { article, video: videoId } = recipesByTitle.get(r.title) || {};
  if (article) link('愛料理食譜', 'https://icook.tw/recipes/' + article);
  if (videoId) link('教學影片', 'https://www.youtube.com/watch?v=' + videoId);
  else
    link(
      '搜尋 YouTube 教學',
      'https://www.youtube.com/results?search_query=' + encodeURIComponent(r.title + ' 做法'),
    );
  if (!article && !videoId) link('搜尋愛料理', 'https://icook.tw/search/' + encodeURIComponent(r.title));
  return row;
}
function renderRecipes() {
  if (byId('menu').hidden) return;
  const stock = usable();
  byId('stockMode').setAttribute('aria-pressed', String(!browsing));
  byId('allMode').setAttribute('aria-pressed', String(browsing));
  for (const b of byId('filters').children) b.hidden = browsing && b.textContent === 'AI 推薦';
  aiButton.disabled = loading || !stock.length;
  byId('inventory').textContent = stock.length
    ? '可用食材 · ' + stock.map((i) => i.name + (soon(i) ? '（即期）' : '')).join('、')
    : browsing
      ? '尚無可用食材，仍可查看每道料理的用量和做法。'
      : '冰箱尚無可用食材，點「內建食譜」即可瀏覽所有料理。';
  for (const b of byId('filters').children)
    b.setAttribute(
      'aria-pressed',
      String(b.textContent === '全部' ? !selected.size : selected.has(b.textContent)),
    );
  const list = byId('recipes');
  const opened = new Set([...list.querySelectorAll('details[open]')].map((d) => d.dataset.title));
  list.replaceChildren();
  renderRemoved();
  const results = findRecipes(stock);
  byId('recipeStatus').textContent = results.length
    ? '共 ' + results.length + ' 道 · 點選菜名查看做法'
    : search.value.trim()
      ? '找不到相符的料理，請換個關鍵字或清除篩選。'
      : !stock.length && !browsing
        ? ''
        : selected.size
          ? '沒有符合的料理，試試「全部」。'
          : '沒有符合的食譜，試試 AI 智慧推薦。';
  for (const missing of [false, true]) {
    const group = results.filter((r) => !!r.need.length === missing);
    if (!group.length) continue;
    if (stock.length)
      list.append(el('h3', (missing ? '還缺食材' : '可直接製作') + ' · ' + group.length + ' 道'));
    const ul = el('ul');
    const slot = Number(missing);
    for (const r of group.slice(0, limits[slot])) {
      const li = el('li'),
        row = recipeRow(r, stock.length > 0);
      row.open = opened.has(r.title);
      li.className = 'recipeItem';
      const del = button('刪除', () => changeRemoved(r.title, true), 'link red deleteRecipe');
      del.setAttribute('aria-label', '刪除食譜 ' + r.title);
      li.append(row, del);
      ul.append(li);
    }
    list.append(ul);
    const remaining = group.length - limits[slot];
    if (remaining > 0)
      list.append(
        button(
          '再顯示 ' + Math.min(pageSize, remaining) + ' 道（剩 ' + remaining + ' 道）',
          () => {
            const next = group[limits[slot]].title;
            limits[slot] += pageSize;
            renderRecipes();
            [...list.querySelectorAll('details')]
              .find((d) => d.dataset.title === next)
              ?.querySelector('summary')
              .focus({ preventScroll: true });
          },
          'more',
        ),
      );
  }
}
aiButton.onclick = async () => {
  if (loading || !usable().length) return;
  const status = byId('aiStatus');
  loading = true;
  aiButton.disabled = true;
  aiButton.textContent = '生成中…';
  status.textContent = '正在安排料理，等待時也可以查看下方食譜。';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 65000);
  try {
    const payload = usable().map((i) => ({ name: canonical(i.name), quantity: i.quantity, soon: soon(i) }));
    const data = await post('recipes', { items: payload }, controller.signal);
    if (!data.recipes?.length) {
      status.textContent = '沒有合適的新料理，試著再加幾樣食材。';
      return;
    }
    generated = data.recipes;
    setScope(false);
    const count = generated.filter((r) => !removed.has(r.title)).length;
    status.textContent =
      '已生成 ' +
      generated.length +
      ' 道料理' +
      (count === generated.length ? '' : '，已排除 ' + (generated.length - count) + ' 道先前刪除的料理') +
      '。點「AI 推薦」只看生成結果。';
    try {
      localStorage.setItem(aiKey, JSON.stringify(generated));
    } catch {
      status.textContent += ' 儲存空間不足，僅保留於本頁。';
    }
  } catch (e) {
    status.textContent = (e.name === 'AbortError' ? '等待逾時，請重試。' : e.message) + ' 仍可查看原有食譜。';
  } finally {
    clearTimeout(timeout);
    loading = false;
    aiButton.textContent = '✦ AI 智慧推薦';
    renderRecipes();
  }
};
window.addEventListener('pagehide', () => closeCamera());
let lastDay = today();
function syncDate() {
  if (today() !== lastDay) {
    lastDay = today();
    renderList();
  }
}
setInterval(syncDate, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) closeCamera();
  else syncDate();
});
mode();
renderList();
