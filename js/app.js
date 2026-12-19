/*
 * Noticer 网页版交互：表单状态、多色高亮（区间存储 + 逐字点选）、模板/强调色/尺寸、实时预览与导出。
 * 数据结构与 APK 一致：highlights = [{start, end, color}]，start/end 是正文的绝对字符下标。
 */
(function () {
  'use strict';

  const R = window.NoticerRenderer;

  // 与 APK HighlightOps.kt 一致的可选高亮色（不含“原色”，原色 = null 清除）
  const HIGHLIGHT_COLORS = [0xFFE53935, 0xFFFB8C00, 0xFFFBC02D, 0xFF43A047, 0xFF1E88E5, 0xFF8E24AA];
  const HL_NAMES = ['红', '橙', '黄', '绿', '蓝', '紫'];
  const ACCENTS = [0xFFC62828, 0xFFE65100, 0xFFF9A825, 0xFF2E7D32, 0xFF1565C0, 0xFF6A1B9A, 0xFF00838F, 0xFF424242, 0xFFFFFFFF];
  const STORAGE_KEY = 'noticer_web_draft_v1';

  // ======================= 高亮纯函数 =======================

  function hex(c) {
    return '#' + (((c >>> 0) & 0xFFFFFF).toString(16)).padStart(6, '0');
  }
  function rgba(c, a) {
    const u = c >>> 0;
    return 'rgba(' + ((u >>> 16) & 255) + ',' + ((u >>> 8) & 255) + ',' + (u & 255) + ',' + a + ')';
  }

  /** 某个字符下标命中的高亮颜色，没有返回 null */
  function highlightColorAt(spans, index) {
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      if (index >= sp.start && index < sp.end) return sp.color;
    }
    return null;
  }

  /** 去掉与 [start, end) 重叠的部分，其余高亮原样保留 */
  function removeSpanAt(spans, start, end) {
    if (end <= start) return spans;
    const result = [];
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      if (sp.end <= start || sp.start >= end) {
        result.push(sp);
        continue;
      }
      if (sp.start < start) result.push({ start: sp.start, end: start, color: sp.color });
      if (sp.end > end) result.push({ start: end, end: sp.end, color: sp.color });
    }
    return result;
  }

  /** 只合并同色且相邻/重叠的片段，不同颜色互不干扰 */
  function mergeSpans(spans) {
    const sorted = spans.filter(function (s) { return s.end > s.start; })
      .sort(function (a, b) { return a.start - b.start; });
    const merged = [];
    for (let i = 0; i < sorted.length; i++) {
      const sp = sorted[i];
      const last = merged[merged.length - 1];
      if (!last || last.color !== sp.color || sp.start > last.end) {
        merged.push({ start: sp.start, end: sp.end, color: sp.color });
      } else {
        merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, sp.end), color: last.color };
      }
    }
    return merged;
  }

  /** 新增高亮：先把新区间从旧高亮里挖掉，再放上新区间，同色相邻合并；只影响被改的区间 */
  function addSpan(spans, start, end, color) {
    if (end <= start) return spans;
    const rest = removeSpanAt(spans, start, end);
    return mergeSpans(rest.concat([{ start: start, end: end, color: color }]));
  }

  /** 编辑正文后把高亮区间映射到新文本上：改动点前不变、改动点后整体平移、被删部分收缩/丢弃，颜色保留 */
  function remapSpans(oldStr, newStr, spans) {
    if (!spans.length || oldStr === newStr) return spans;
    const oldLen = oldStr.length, newLen = newStr.length;
    if (oldLen === 0 || newLen === 0) return [];

    const maxPrefix = Math.min(oldLen, newLen);
    let prefix = 0;
    while (prefix < maxPrefix && oldStr[prefix] === newStr[prefix]) prefix++;

    const maxSuffix = Math.min(oldLen - prefix, newLen - prefix);
    let suffix = 0;
    while (suffix < maxSuffix && oldStr[oldLen - 1 - suffix] === newStr[newLen - 1 - suffix]) suffix++;

    const oldChangeEnd = oldLen - suffix;
    const delta = newLen - oldLen;

    const result = [];
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      const a = Math.max(0, Math.min(oldLen, sp.start));
      const b = Math.max(0, Math.min(oldLen, sp.end));
      if (b <= a) continue;
      let na, nb;
      if (b <= prefix) {
        na = a; nb = b;
      } else if (a >= oldChangeEnd) {
        na = a + delta; nb = b + delta;
      } else {
        na = Math.min(a, prefix);
        nb = b >= oldChangeEnd ? b + delta : prefix;
      }
      const ca = Math.max(0, Math.min(newLen, na));
      const cb = Math.max(0, Math.min(newLen, nb));
      if (cb > ca) result.push({ start: ca, end: cb, color: sp.color });
    }
    return mergeSpans(result);
  }

  /** 选中的字下标（可能不连续）转成若干连续区间 [start, end) */
  function selectedToRanges(indices) {
    if (!indices || indices.size === 0) return [];
    const sorted = Array.from(indices).sort(function (a, b) { return a - b; });
    const result = [];
    let s = sorted[0], e = s + 1;
    for (let i = 1; i < sorted.length; i++) {
      const v = sorted[i];
      if (v === e) {
        e++;
      } else {
        result.push([s, e]);
        s = v; e = v + 1;
      }
    }
    result.push([s, e]);
    return result;
  }

  // ======================= 初始示例 =======================

  const SAMPLE_BODY = [
    '各团支部、全体团员：',
    '为深入推进党史学习教育，引导广大团员青年坚定理想信念，校团委决定开展「学党史·强信念」主题团日活动。',
    '现将有关事项通知如下：',
    '一、活动时间：12月22日19:00',
    '二、活动地点：大学生活动中心报告厅',
    '三、参加人员：各团支部书记及团员代表',
    '请各团支部提前十分钟到场签到，活动期间保持会场安静。'
  ].join('\n');

  function sampleSpans(body) {
    const res = [];
    function add(sub, color) {
      const i = body.indexOf(sub);
      if (i >= 0) res.push({ start: i, end: i + sub.length, color: color });
    }
    add('学党史·强信念', 0xFFFBC02D);
    add('12月22日19:00', 0xFFE53935);
    add('大学生活动中心报告厅', 0xFF1E88E5);
    return mergeSpans(res);
  }

  function emptyState() {
    return {
      title: '', body: '', time: '', location: '', qrContent: '', issuer: '',
      logoDataUrl: null,
      highlights: [],
      accentColor: 0xFFC62828,
      templateId: 'solemn_red',
      aspect: 'long',
      // 仅界面态，不持久化
      pickColor: null,        // null = 原色（清除高亮）
      selecting: false,
      selected: new Set(),
      showPalette: false
    };
  }

  function sampleState() {
    const s = emptyState();
    s.title = '关于开展「学党史·强信念」主题团日活动的通知';
    s.body = SAMPLE_BODY;
    s.highlights = sampleSpans(SAMPLE_BODY);
    s.time = '12月22日（周二）19:00';
    s.location = '大学生活动中心 报告厅';
    s.qrContent = 'https://example.com/tuanri-signup';
    s.issuer = '校团委组织部';
    return s;
  }

  // ======================= 状态 & DOM =======================

  let state = emptyState();
  const el = {};

  function $(id) { return document.getElementById(id); }

  function cacheEls() {
    [
      'fTitle', 'fTime', 'fLocation', 'fQr', 'fIssuer', 'logoFile',
      'btnPickColor', 'btnSelectMode', 'btnApply', 'palette',
      'selectMode', 'selectHint', 'charBox', 'selectCount', 'editMode', 'editorMirror', 'editorInput',
      'chipList', 'btnPickLogo', 'logoStatus', 'btnDefaultLogo',
      'templateStrip', 'accentRow', 'pillLong', 'pillSquare',
      'previewCanvas', 'previewSize', 'btnGenerate', 'btnReset', 'btnGenerateBar',
      'modal', 'modalBackdrop', 'modalSize', 'resultImg', 'btnCloseModal', 'btnShare', 'btnDownload',
      'toast'
    ].forEach(function (id) { el[id] = $(id); });
  }

  // ======================= 草稿持久化 =======================

  let saveTimer = null;
  let previewTimer = null;

  function draftObject() {
    return {
      title: state.title, body: state.body, time: state.time, location: state.location,
      qrContent: state.qrContent, issuer: state.issuer,
      logoDataUrl: state.logoDataUrl,
      highlights: state.highlights,
      accentColor: state.accentColor,
      templateId: state.templateId,
      aspect: state.aspect
    };
  }

  function saveDraftNow() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(draftObject()));
    } catch (e) {
      // Logo 太大可能超配额：退而只存文字内容
      try {
        const d = draftObject();
        d.logoDataUrl = null;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(d));
      } catch (_) { /* 忽略 */ }
    }
  }

  function saveDraftSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDraftNow, 250);
  }

  function loadInitialState() {
    let loaded = null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) loaded = JSON.parse(raw);
    } catch (_) { loaded = null; }
    if (!loaded || typeof loaded !== 'object') {
      state = sampleState();
      return;
    }
    const s = emptyState();
    ['title', 'body', 'time', 'location', 'qrContent', 'issuer'].forEach(function (k) {
      if (typeof loaded[k] === 'string') s[k] = loaded[k];
    });
    if (typeof loaded.logoDataUrl === 'string' && loaded.logoDataUrl.indexOf('data:image') === 0) {
      s.logoDataUrl = loaded.logoDataUrl;
    }
    s.templateId = R.findTemplate(loaded.templateId).id;
    s.accentColor = (typeof loaded.accentColor === 'number') ? (loaded.accentColor >>> 0) : s.accentColor;
    s.aspect = loaded.aspect === 'square' ? 'square' : 'long';
    if (Array.isArray(loaded.highlights)) {
      s.highlights = mergeSpans(loaded.highlights
        .filter(function (sp) {
          return sp && typeof sp.start === 'number' && typeof sp.end === 'number' && typeof sp.color === 'number' &&
            sp.start >= 0 && sp.end <= s.body.length && sp.end > sp.start;
        })
        .map(function (sp) {
          return { start: Math.floor(sp.start), end: Math.floor(sp.end), color: sp.color >>> 0 };
        }));
    }
    state = s;
  }

  // ======================= 高亮工具条 / 调色板 =======================

  function buildPalette() {
    el.palette.innerHTML = '';
    const items = [{ value: null, label: '原色' }].concat(
      HIGHLIGHT_COLORS.map(function (c, i) { return { value: c, label: HL_NAMES[i] }; })
    );
    items.forEach(function (it) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pal-item';
      b.dataset.value = it.value == null ? 'none' : String(it.value);
      const dot = document.createElement('span');
      dot.className = 'pal-dot' + (it.value == null ? ' none' : '');
      if (it.value != null) dot.style.background = hex(it.value);
      const lab = document.createElement('span');
      lab.className = 'pal-label';
      lab.textContent = it.label;
      b.append(dot, lab);
      b.addEventListener('click', function () {
        state.pickColor = it.value;
        state.showPalette = false;
        renderToolbar();
        if (state.selecting) renderCharBoxes();
      });
      el.palette.appendChild(b);
    });
  }

  function renderToolbar() {
    const pick = state.pickColor;

    // 「高亮颜色」按钮左侧色点
    el.btnPickColor.innerHTML = '';
    const sw = document.createElement('span');
    sw.className = 'swatch' + (pick == null ? ' none' : '');
    if (pick != null) sw.style.background = hex(pick);
    el.btnPickColor.append(sw, document.createTextNode('高亮颜色'));

    el.btnSelectMode.textContent = state.selecting ? '退出选择' : '开始选择';
    el.btnSelectMode.classList.toggle('active', state.selecting);
    el.btnApply.disabled = !(state.selecting && state.selected.size > 0);
    el.palette.classList.toggle('hidden', !state.showPalette);

    el.palette.querySelectorAll('.pal-item').forEach(function (node) {
      const v = node.dataset.value;
      const chosen = v === 'none' ? pick == null : Number(v) === pick;
      node.classList.toggle('chosen', chosen);
      const dot = node.querySelector('.pal-dot');
      const old = dot.querySelector('.check');
      if (old) old.remove();
      if (chosen && v !== 'none') {
        const c = document.createElement('span');
        c.className = 'check';
        c.textContent = '✓';
        dot.appendChild(c);
      }
    });

    el.selectMode.classList.toggle('hidden', !state.selecting);
    el.editMode.classList.toggle('hidden', state.selecting);

    el.selectHint.textContent = pick == null
      ? '当前是「原色」：选中的字点「确定」会清除其上原有高亮；要加高亮先点「高亮颜色」选色'
      : '点下面的字来选中（可多次点，选中的字会变色），选好颜色后点「确定」';
    el.selectHint.style.color = pick == null ? '#C62828' : '#8A6D3B';
  }

  function selectedCharCount() {
    let n = 0;
    state.selected.forEach(function (k) {
      const c = state.body.charCodeAt(k);
      if (!(c >= 0xdc00 && c <= 0xdfff)) n++;
    });
    return n;
  }

  /** 逐字选择模式：每个字（含原有高亮底色）都是可点方块，点一下选中/取消 */
  function renderCharBoxes() {
    const box = el.charBox;
    box.innerHTML = '';
    if (!state.selecting) {
      el.selectCount.textContent = '';
      return;
    }
    const body = state.body;
    if (!body) {
      const note = document.createElement('div');
      note.className = 'empty-note';
      note.textContent = '正文还是空的，先点「退出选择」去输入正文';
      box.appendChild(note);
    } else {
      const flow = document.createElement('div');
      flow.className = 'char-flow';
      const pick = state.pickColor;
      const clearing = pick == null;
      let i = 0;
      while (i < body.length) {
        // 合并代理对（emoji 等）为一个方块，下标仍按 UTF-16 字符单元计，与高亮区间一致
        let ch = body[i], len = 1;
        const code = body.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < body.length) {
          const lo = body.charCodeAt(i + 1);
          if (lo >= 0xdc00 && lo <= 0xdfff) { ch = body.slice(i, i + 2); len = 2; }
        }
        const idx = i;
        const hl = highlightColorAt(state.highlights, idx);
        const isSel = state.selected.has(idx);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'char' + (ch === '\n' ? ' br' : ch === ' ' ? ' sp' : '');

        let bg, outline = null, color = '#333333';
        if (isSel && clearing) {
          bg = '#ffffff'; outline = '#C62828'; color = '#C62828';
        } else if (isSel) {
          bg = rgba(pick, 0.60); outline = hex(pick); color = '#1A1A1A';
        } else if (hl != null) {
          bg = rgba(hl, 0.38); outline = hex(hl);
        } else if (ch === '\n' || ch === ' ') {
          bg = '#efefef';
        } else {
          bg = '#f7f7f7';
        }
        btn.style.background = bg;
        btn.style.color = color;
        btn.style.fontWeight = (isSel || hl != null) ? '700' : '400';
        if (outline) {
          btn.style.outline = '1.5px solid ' + outline;
          btn.style.outlineOffset = '-1px';
        }
        btn.textContent = ch === '\n' ? '↵' : ch === ' ' ? '␣' : ch === '\t' ? '⇥' : ch;
        btn.addEventListener('click', function () {
          for (let k = 0; k < len; k++) {
            const key = idx + k;
            if (state.selected.has(key)) state.selected.delete(key);
            else state.selected.add(key);
          }
          renderCharBoxes();
          renderToolbar();
        });
        flow.appendChild(btn);
        i += len;
      }
      box.appendChild(flow);
    }

    if (state.selected.size > 0) {
      const n = selectedCharCount();
      el.selectCount.textContent = state.pickColor == null
        ? '已选中 ' + n + ' 个字，点「确定」将清除这些字上的原有高亮'
        : '已选中 ' + n + ' 个字，点「确定」给它们加上当前颜色';
    } else {
      el.selectCount.textContent = '';
    }
  }

  function setSelecting(on) {
    state.selecting = on;
    state.selected = new Set();
    state.showPalette = false;
    renderToolbar();
    renderCharBoxes();
  }

  function applyHighlight() {
    const pick = state.pickColor;
    let spans = state.highlights.slice();
    const ranges = selectedToRanges(state.selected);
    for (let i = 0; i < ranges.length; i++) {
      const rs = ranges[i][0], re = ranges[i][1];
      spans = pick == null ? removeSpanAt(spans, rs, re) : addSpan(spans, rs, re, pick);
    }
    state.highlights = spans;
    state.selected = new Set();
    state.selecting = false;
    renderToolbar();
    renderEditorMirror();
    renderChips();
    onChange();
  }

  // ======================= 正文编辑（透明 textarea + 高亮镜像层） =======================

  function renderEditorMirror() {
    const mirror = el.editorMirror;
    mirror.innerHTML = '';
    const body = state.body;
    if (!body) return;
    const spans = state.highlights;
    let i = 0;
    while (i < body.length) {
      const color = highlightColorAt(spans, i);
      let j = i + 1;
      while (j < body.length && highlightColorAt(spans, j) === color) j++;
      const seg = body.slice(i, j);
      if (color == null) {
        mirror.appendChild(document.createTextNode(seg));
      } else {
        const s = document.createElement('span');
        s.className = 'hl';
        s.style.backgroundColor = rgba(color, 0.38);
        s.textContent = seg;
        mirror.appendChild(s);
      }
      i = j;
    }
    // 结尾换行在 pre-wrap 里需要占位，保证镜像高度与 textarea 一致
    if (body.endsWith('\n')) mirror.appendChild(document.createTextNode('\u200b'));
  }

  function renderChips() {
    const wrap = el.chipList;
    wrap.innerHTML = '';
    const spans = state.highlights;
    if (!spans.length) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    const title = document.createElement('div');
    title.className = 'chips-title';
    title.textContent = '已高亮 ' + spans.length + ' 处（点标签可取消该条）：';
    wrap.appendChild(title);

    spans.forEach(function (sp) {
      const s = Math.max(0, Math.min(state.body.length, sp.start));
      const e = Math.max(0, Math.min(state.body.length, sp.end));
      const text = e > s ? state.body.substring(s, e) : '';
      const label = text.length > 10 ? text.slice(0, 10) + '…' : text.replace(/\n/g, ' ');
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.title = '取消这条高亮';
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = hex(sp.color);
      const lab = document.createElement('span');
      lab.className = 'lab';
      lab.textContent = label;
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '✕';
      chip.append(dot, lab, x);
      chip.addEventListener('click', function () {
        state.highlights = removeSpanAt(state.highlights, sp.start, sp.end);
        renderEditorMirror();
        renderChips();
        renderToolbar();
        onChange();
      });
      wrap.appendChild(chip);
    });
  }

  // ======================= 模板 / 强调色 / 尺寸 / Logo =======================

  function buildTemplateStrip() {
    const strip = el.templateStrip;
    strip.innerHTML = '';
    R.TEMPLATES.forEach(function (t) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tpl';
      b.dataset.id = t.id;
      const img = document.createElement('img');
      img.src = t.bg;
      img.alt = t.name;
      img.loading = 'lazy';
      const sp = document.createElement('span');
      sp.textContent = t.name;
      b.append(img, sp);
      b.addEventListener('click', function () {
        state.templateId = t.id;
        state.accentColor = t.accent;
        renderTemplateStrip();
        renderAccentRow();
        onChange();
      });
      strip.appendChild(b);
    });
    renderTemplateStrip();
  }

  function renderTemplateStrip() {
    el.templateStrip.querySelectorAll('.tpl').forEach(function (b) {
      b.classList.toggle('selected', b.dataset.id === state.templateId);
    });
  }

  function buildAccentRow() {
    el.accentRow.innerHTML = '';
    ACCENTS.forEach(function (c) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'accent';
      b.dataset.color = String(c);
      b.style.background = hex(c);
      b.title = '强调色 ' + hex(c);
      b.addEventListener('click', function () {
        state.accentColor = c;
        renderAccentRow();
        onChange();
      });
      el.accentRow.appendChild(b);
    });
    renderAccentRow();
  }

  function renderAccentRow() {
    el.accentRow.querySelectorAll('.accent').forEach(function (b) {
      b.classList.toggle('chosen', Number(b.dataset.color) === state.accentColor);
    });
  }

  function renderAspect() {
    const isLong = state.aspect === 'long';
    el.pillLong.classList.toggle('selected', isLong);
    el.pillSquare.classList.toggle('selected', !isLong);
    el.pillLong.textContent = (isLong ? '✓ ' : '') + '长图 9:16（发群推荐）';
    el.pillSquare.textContent = (!isLong ? '✓ ' : '') + '方图 1:1';
  }

  function renderLogoRow() {
    const has = !!state.logoDataUrl;
    el.logoStatus.textContent = has ? 'Logo：使用自定义图片' : 'Logo：使用默认班徽';
    el.btnDefaultLogo.classList.toggle('hidden', !has);
  }

  // ======================= 预览 / 生成 / 导出 =======================

  function currentData() {
    return {
      title: state.title,
      body: state.body,
      time: state.time,
      location: state.location,
      qrContent: state.qrContent,
      issuer: state.issuer,
      logoDataUrl: state.logoDataUrl,
      highlights: state.highlights,
      accentColor: state.accentColor,
      templateId: state.templateId,
      aspect: state.aspect
    };
  }

  let previewSeq = 0;

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 90);
  }

  async function refreshPreview() {
    const seq = ++previewSeq;
    try {
      const res = await R.renderPoster(currentData(), document.createElement('canvas'));
      if (seq !== previewSeq) return;
      const pc = el.previewCanvas;
      pc.width = res.width;
      pc.height = res.height;
      pc.getContext('2d').drawImage(res.canvas, 0, 0);
      el.previewSize.textContent = res.width + ' × ' + res.height;
    } catch (e) {
      // 预览失败不打断输入
      if (window.console && console.warn) console.warn('预览渲染失败', e);
    }
  }

  function onChange() {
    saveDraftSoon();
    schedulePreview();
  }

  let resultCanvas = null;
  let resultName = '';

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  async function generatePoster() {
    if (!state.title.trim() && !state.body.trim()) {
      toast('先填写标题或正文再生成');
      return;
    }
    try {
      const res = await R.renderPoster(currentData(), document.createElement('canvas'));
      resultCanvas = res.canvas;
      const now = new Date();
      resultName = 'Noticer_' + now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate()) +
        '_' + pad2(now.getHours()) + pad2(now.getMinutes()) + '.png';
      el.resultImg.src = res.canvas.toDataURL('image/png');
      el.modalSize.textContent = res.width + ' × ' + res.height;
      el.modal.classList.remove('hidden');
      document.body.classList.add('modal-open');
    } catch (e) {
      toast('生成失败：' + (e && e.message ? e.message : '未知错误'));
    }
  }

  function closeModal() {
    el.modal.classList.add('hidden');
    document.body.classList.remove('modal-open');
  }

  function downloadResult() {
    if (!resultCanvas) return;
    resultCanvas.toBlob(function (blob) {
      if (!blob) { toast('导出失败，请重试'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = resultName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      toast('已下载 ' + resultName);
    }, 'image/png');
  }

  async function shareResult() {
    if (!resultCanvas) return;
    try {
      const blob = await new Promise(function (resolve) { resultCanvas.toBlob(resolve, 'image/png'); });
      if (!blob) throw new Error('no blob');
      const file = new File([blob], resultName, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: '通知海报' });
      } else {
        toast('当前浏览器不支持直接分享，请点「下载 PNG」保存后发送');
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      toast('分享不可用，请点「下载 PNG」保存后发送');
    }
  }

  let toastTimer = null;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.classList.remove('show'); }, 2200);
  }

  // ======================= 重置 =======================

  function populateInputs() {
    el.fTitle.value = state.title;
    el.fTime.value = state.time;
    el.fLocation.value = state.location;
    el.fQr.value = state.qrContent;
    el.fIssuer.value = state.issuer;
    el.editorInput.value = state.body;
  }

  function resetAll() {
    if (!window.confirm('确定清空已填写的全部内容？')) return;
    const keep = { templateId: state.templateId, accentColor: state.accentColor, aspect: state.aspect };
    state = emptyState();
    state.templateId = keep.templateId;
    state.accentColor = keep.accentColor;
    state.aspect = keep.aspect;
    populateInputs();
    renderLogoRow();
    renderAspect();
    renderToolbar();
    renderEditorMirror();
    renderChips();
    onChange();
    toast('已清空，可以重新填写了');
  }

  // ======================= 事件绑定 =======================

  function bindEvents() {
    el.fTitle.addEventListener('input', function () { state.title = el.fTitle.value; onChange(); });
    el.fTime.addEventListener('input', function () { state.time = el.fTime.value; onChange(); });
    el.fLocation.addEventListener('input', function () { state.location = el.fLocation.value; onChange(); });
    el.fQr.addEventListener('input', function () { state.qrContent = el.fQr.value; onChange(); });
    el.fIssuer.addEventListener('input', function () { state.issuer = el.fIssuer.value; onChange(); });

    // 正文输入：改字时高亮区间跟着差值平移，颜色保留
    el.editorInput.addEventListener('input', function () {
      const newText = el.editorInput.value;
      const oldText = state.body;
      if (newText !== oldText) {
        state.highlights = remapSpans(oldText, newText, state.highlights);
        state.body = newText;
      }
      renderEditorMirror();
      renderChips();
      onChange();
    });
    el.editorInput.addEventListener('focus', function () { el.editMode.classList.add('focused'); });
    el.editorInput.addEventListener('blur', function () { el.editMode.classList.remove('focused'); });

    // 三个按钮
    el.btnPickColor.addEventListener('click', function () {
      state.showPalette = !state.showPalette;
      renderToolbar();
    });
    el.btnSelectMode.addEventListener('click', function () { setSelecting(!state.selecting); });
    el.btnApply.addEventListener('click', applyHighlight);

    // Logo
    el.btnPickLogo.addEventListener('click', function () { el.logoFile.click(); });
    el.logoFile.addEventListener('change', function () {
      const f = el.logoFile.files && el.logoFile.files[0];
      if (!f) return;
      if (!/^image\//.test(f.type)) { toast('请选择图片文件'); el.logoFile.value = ''; return; }
      const reader = new FileReader();
      reader.onload = function () {
        state.logoDataUrl = String(reader.result);
        renderLogoRow();
        onChange();
        toast('已更换 Logo');
      };
      reader.onerror = function () { toast('图片读取失败'); };
      reader.readAsDataURL(f);
      el.logoFile.value = '';
    });
    el.btnDefaultLogo.addEventListener('click', function () {
      state.logoDataUrl = null;
      renderLogoRow();
      onChange();
      toast('已恢复默认班徽');
    });

    // 尺寸
    el.pillLong.addEventListener('click', function () { state.aspect = 'long'; renderAspect(); onChange(); });
    el.pillSquare.addEventListener('click', function () { state.aspect = 'square'; renderAspect(); onChange(); });

    // 生成 / 重置 / 弹窗
    el.btnGenerate.addEventListener('click', generatePoster);
    el.btnGenerateBar.addEventListener('click', generatePoster);
    el.btnReset.addEventListener('click', resetAll);
    el.btnCloseModal.addEventListener('click', closeModal);
    el.modalBackdrop.addEventListener('click', closeModal);
    el.btnDownload.addEventListener('click', downloadResult);
    el.btnShare.addEventListener('click', shareResult);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !el.modal.classList.contains('hidden')) closeModal();
    });
  }

  // ======================= 启动 =======================

  function init() {
    cacheEls();
    loadInitialState();
    buildPalette();
    buildTemplateStrip();
    buildAccentRow();
    bindEvents();
    populateInputs();
    renderLogoRow();
    renderAspect();
    renderToolbar();
    renderEditorMirror();
    renderChips();
    schedulePreview();
    saveDraftSoon();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
