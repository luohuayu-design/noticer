/*
 * Noticer 海报渲染器（Canvas 2D）
 * 逻辑与 APK 的 PosterRenderer.kt 一致：1080 宽、长图动态高度 / 方图自动缩字号、
 * 背景 cover + 半透明遮罩、标题/信息卡/正文（含多色高亮）/二维码/Logo/落款/日期。
 * 方图改进：标题自动缩到 ≤2 行、缩字号尽量保持 1:1，实在放不下才自动加高，避免正文压住底部。
 */
(function (global) {
  'use strict';

  const FONT_FAMILY = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC","Noto Sans CJK SC","Source Han Sans SC",sans-serif';

  const TEMPLATES = [
    { id: 'solemn_red',     name: '庄重红', bg: 'assets/bg/red_13216333.jpg',   dark: true,  accent: 0xFFE8B44A },
    { id: 'pure_red',       name: '中国红', bg: 'assets/bg/red_11255287.jpg',   dark: true,  accent: 0xFFFFD54F },
    { id: 'silk_red',       name: '绸缎红', bg: 'assets/bg/red_34229968.jpg',   dark: true,  accent: 0xFFFFCC80 },
    { id: 'deep_blue',      name: '深蓝',   bg: 'assets/bg/blue_6985132.jpg',   dark: true,  accent: 0xFF64B5F6 },
    { id: 'fresh_green',    name: '清新绿', bg: 'assets/bg/green_6985277.jpg',  dark: false, accent: 0xFF2E7D32 },
    { id: 'elegant_purple', name: '雅紫',   bg: 'assets/bg/purple_7135012.jpg', dark: false, accent: 0xFF6A1B9A },
    { id: 'vivid_orange',   name: '活力橙', bg: 'assets/bg/orange_36151754.jpg', dark: false, accent: 0xFFE65100 },
    { id: 'cream',          name: '米白',   bg: 'assets/bg/cream_13907756.jpg', dark: false, accent: 0xFFB71C1C }
  ];

  function findTemplate(id) {
    return TEMPLATES.find(function (t) { return t.id === id; }) || TEMPLATES[0];
  }

  function fontPx(size, bold) {
    return (bold ? 'bold ' : '') + size + 'px ' + FONT_FAMILY;
  }

  function hexColor(c) {
    return '#' + (((c >>> 0) & 0xFFFFFF).toString(16)).padStart(6, '0');
  }

  /** 深色模板把高亮色往白色混 35% 提亮，浅色模板保持原色 */
  function adjustHighlightColor(color, darkBg) {
    const u = color >>> 0;
    if (!darkBg) return u;
    const r = (u >>> 16) & 255, g = (u >>> 8) & 255, b = u & 255;
    const up = function (c) { return Math.min(255, Math.floor(c + (255 - c) * 0.35)); };
    return (0xFF000000 | (up(r) << 16) | (up(g) << 8) | up(b)) >>> 0;
  }

  // ---------- 图片缓存 ----------
  const imageCache = new Map();

  function loadImage(src) {
    if (!src) return Promise.resolve(null);
    if (imageCache.has(src)) return imageCache.get(src);
    const p = new Promise(function (resolve) {
      const img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { resolve(null); };
      img.src = src;
    });
    imageCache.set(src, p);
    return p;
  }

  // ---------- 文字折行 / 截断 ----------
  function wrapText(text, ctx, font, maxWidth) {
    const result = [];
    ctx.font = font;
    const paras = String(text).split('\n');
    for (let pi = 0; pi < paras.length; pi++) {
      const para = paras[pi];
      if (para.length === 0) { result.push(''); continue; }
      let line = '';
      for (let i = 0; i < para.length; i++) {
        const ch = para[i];
        const test = line + ch;
        if (ctx.measureText(test).width > maxWidth && line.length > 0) {
          result.push(line);
          line = ch;
        } else {
          line = test;
        }
      }
      if (line.length > 0) result.push(line);
    }
    return result;
  }

  function fitText(text, ctx, font, maxWidth) {
    if (!text) return '';
    ctx.font = font;
    let sb = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ctx.measureText(sb + ch).width > maxWidth && sb.length > 0) break;
      sb += ch;
    }
    return sb.length > 0 ? sb : text.substring(0, 1);
  }

  /** 按宽度折行，同时保留每行在原文中的绝对起始下标（高亮按绝对下标判定，跨行也能画） */
  function wrapBody(text, ctx, font, maxWidth) {
    const result = [];
    if (!text) return result;
    let base = 0;
    const paras = text.split('\n');
    ctx.font = font;
    for (let pi = 0; pi < paras.length; pi++) {
      const para = paras[pi];
      if (para.length === 0) {
        result.push({ text: '', start: base });
      } else {
        let line = '';
        let lineStart = base;
        for (let i = 0; i < para.length; i++) {
          const ch = para[i];
          const test = line + ch;
          if (ctx.measureText(test).width > maxWidth && line.length > 0) {
            result.push({ text: line, start: lineStart });
            line = ch;
            lineStart = base + i;
          } else {
            line = test;
          }
        }
        if (line.length > 0) result.push({ text: line, start: lineStart });
      }
      base += para.length;
      if (pi < paras.length - 1) base += 1;
    }
    return result;
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function drawImageCover(ctx, img, W, H) {
    const scale = Math.max(W / img.width, H / img.height);
    const sw = img.width * scale, sh = img.height * scale;
    const sx = (W - sw) / 2, sy = (H - sh) / 2;
    ctx.drawImage(img, sx, sy, sw, sh);
  }

  // ---------- 二维码 ----------
  function makeQrCanvas(content, size) {
    if (typeof qrcode !== 'function') return null;
    try {
      if (qrcode.stringToBytesFuncs && qrcode.stringToBytesFuncs['UTF-8']) {
        qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
      }
      const qr = qrcode(0, 'M');
      qr.addData(content);
      qr.make();
      const n = qr.getModuleCount();
      const c = document.createElement('canvas');
      c.width = size; c.height = size;
      const x = c.getContext('2d');
      x.fillStyle = '#FFFFFF';
      x.fillRect(0, 0, size, size);
      x.fillStyle = '#000000';
      const cell = size / n;
      for (let r = 0; r < n; r++) {
        for (let col = 0; col < n; col++) {
          if (qr.isDark(r, col)) {
            const px = Math.floor(col * cell), py = Math.floor(r * cell);
            x.fillRect(px, py, Math.ceil((col + 1) * cell) - px, Math.ceil((r + 1) * cell) - py);
          }
        }
      }
      return c;
    } catch (e) {
      return null;
    }
  }

  // ---------- 正文绘制（多色高亮） ----------
  function hlColorAt(index, spans) {
    for (let k = 0; k < spans.length; k++) {
      const sp = spans[k];
      if (index >= sp.start && index < sp.end) return sp.color;
    }
    return null;
  }

  function drawLineWithHighlights(ctx, line, x, baseline, baseFont, bodySize, baseColor, spans) {
    const t = line.text;
    if (!t) return;
    ctx.font = baseFont;
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';
    if (spans.length === 0) {
      ctx.fillStyle = baseColor;
      ctx.fillText(t, x, baseline);
      return;
    }
    const n = t.length;
    let i = 0;
    let cx = x;
    while (i < n) {
      const color = hlColorAt(line.start + i, spans);
      let j = i + 1;
      while (j < n && hlColorAt(line.start + j, spans) === color) j++;
      const seg = t.slice(i, j);
      ctx.font = baseFont;
      if (color == null) {
        ctx.fillStyle = baseColor;
        ctx.fillText(seg, cx, baseline);
      } else {
        const hex = hexColor(color);
        ctx.fillStyle = hex;
        ctx.strokeStyle = hex;
        // 同色描边模拟加粗，不改 advance 宽度，避免高亮行超出右边距
        ctx.lineWidth = bodySize * 0.035;
        ctx.strokeText(seg, cx, baseline);
        ctx.fillText(seg, cx, baseline);
      }
      cx += ctx.measureText(seg).width; // 用基础字体量宽度，与折行测量一致
      i = j;
    }
  }

  /**
   * 渲染整张海报。
   * @param data {title, body, time, location, qrContent, issuer, logoDataUrl, highlights:[{start,end,color}], accentColor, templateId, aspect}
   * @param targetCanvas 可选，不传则新建
   * @returns {canvas, width, height}
   */
  async function renderPoster(data, targetCanvas) {
    const tpl = findTemplate(data.templateId);
    const W = 1080;
    const M = 84;
    const contentW = W - 2 * M;
    const isSquare = data.aspect === 'square';

    const measureCanvas = document.createElement('canvas');
    const mctx = measureCanvas.getContext('2d');

    // 版面参数：长图沿用 APK 原尺寸；方图收紧留白与底部，给正文腾空间
    const L = isSquare ? {
      topStart: 120, barGap: 52, titleGap: 28,
      infoSize: 36, infoPad: 36, infoTopPad: 16, infoGap: 36,
      footerH: 300, footerOffset: 30,
      qrSize: 200, qrYOff: 14, qrCardPad: 12, qrTipGap: 40, qrTipSize: 24,
      logoSize: 112, issuerSize: 36, dateSize: 24,
      bodyStart: 40, bodyMin: 20
    } : {
      topStart: 150, barGap: 60, titleGap: 34,
      infoSize: 42, infoPad: 44, infoTopPad: 20, infoGap: 44,
      footerH: 360, footerOffset: 40,
      qrSize: 240, qrYOff: 20, qrCardPad: 12, qrTipGap: 48, qrTipSize: 26,
      logoSize: 130, issuerSize: 42, dateSize: 28,
      bodyStart: 46, bodyMin: 26
    };

    // 标题字号与折行：长图固定 104 / 3 行；方图从 88 往下试到 60，优先压到 ≤2 行
    const titleText = (data.title || '').trim() || '通知';
    let titleSize, titleLines;
    if (isSquare) {
      let chosen = null;
      for (let ts = 88; ts >= 60; ts -= 4) {
        const lines = wrapText(titleText, mctx, fontPx(ts, false), contentW).slice(0, 3);
        chosen = { size: ts, lines: lines };
        if (lines.length <= 2) break;
      }
      titleSize = chosen.size;
      titleLines = chosen.lines;
    } else {
      titleSize = 104;
      titleLines = wrapText(titleText, mctx, fontPx(titleSize, false), contentW).slice(0, 3);
    }
    const titleFont = fontPx(titleSize, false);
    const titleFontBold = fontPx(titleSize, true);

    // 时间 / 地点 信息卡
    const infoSize = L.infoSize;
    const infoLines = [];
    if ((data.time || '').trim()) infoLines.push(['时间', data.time]);
    if ((data.location || '').trim()) infoLines.push(['地点', data.location]);

    // 上部固定高度（装饰条 + 标题 + 信息卡）
    let topHeight = L.topStart + L.barGap + titleLines.length * titleSize * 1.28 + L.titleGap;
    if (infoLines.length > 0) {
      topHeight += (infoSize * 1.55 * infoLines.length + L.infoPad) + L.infoGap;
    }

    const footerH = L.footerH;
    const bodyText = data.body || '';
    let bodySize = L.bodyStart;
    let bodyLines = wrapBody(bodyText, mctx, fontPx(bodySize, false), contentW);

    let H;
    if (isSquare) {
      // 方图优先 1080×1080：先缩正文字号（40 → 20）直到放得下；
      // 缩到下限还放不下（正文太长）再自动加高，保证正文不会压到二维码/落款
      const available = 1080 - topHeight - footerH - L.footerOffset;
      if (bodyLines.length > 0) {
        let fitted = false;
        for (let s = L.bodyStart; s >= L.bodyMin; s--) {
          const lines = wrapBody(bodyText, mctx, fontPx(s, false), contentW);
          if (lines.length * s * 1.62 <= available) {
            bodySize = s;
            bodyLines = lines;
            fitted = true;
            break;
          }
        }
        if (!fitted) {
          bodySize = L.bodyMin;
          bodyLines = wrapBody(bodyText, mctx, fontPx(L.bodyMin, false), contentW);
        }
      }
      const need = topHeight + bodyLines.length * bodySize * 1.62 + footerH + L.footerOffset;
      H = Math.max(1080, Math.ceil(need));
    } else {
      // 长图：高度随内容增长，完整显示正文，不省略
      const need = topHeight + bodyLines.length * (bodySize * 1.62) + footerH + 80;
      H = Math.max(1920, Math.floor(need));
    }

    const canvas = targetCanvas || document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    // 背景图 + Logo 并行加载
    const imgs = await Promise.all([
      loadImage(tpl.bg),
      loadImage('assets/logo.png'),
      data.logoDataUrl ? loadImage(data.logoDataUrl) : Promise.resolve(null)
    ]);
    const bgImg = imgs[0];
    const defaultLogo = imgs[1];
    const customLogo = imgs[2];

    // ---- 背景 cover 铺满 ----
    if (bgImg) {
      drawImageCover(ctx, bgImg, W, H);
    } else {
      ctx.fillStyle = tpl.dark ? '#7a1f1f' : '#f3ece4';
      ctx.fillRect(0, 0, W, H);
    }
    // 半透明遮罩：深色压暗，浅色压白，保证文字可读
    ctx.fillStyle = tpl.dark ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.8)';
    ctx.fillRect(0, 0, W, H);

    const accent = hexColor(data.accentColor);
    const textColor = tpl.dark ? '#FFFFFF' : '#1A1A1A';
    const subColor = tpl.dark ? 'rgba(255,255,255,0.867)' : '#444444';
    const cardBg = tpl.dark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.133)';

    let y = L.topStart;

    // 顶部装饰条
    ctx.fillStyle = accent;
    roundRect(ctx, M, y, 96, 12, 6);
    ctx.fill();
    y += L.barGap;

    // 标题
    ctx.fillStyle = textColor;
    ctx.font = titleFontBold;
    for (let i = 0; i < titleLines.length; i++) {
      ctx.fillText(titleLines[i], M, y + titleSize);
      y += titleSize * 1.28;
    }
    y += L.titleGap;

    // 时间 / 地点 信息卡
    if (infoLines.length > 0) {
      const infoLineH = infoSize * 1.55;
      const infoCardH = infoLineH * infoLines.length + L.infoPad;
      ctx.fillStyle = cardBg;
      roundRect(ctx, M, y, W - M - M, infoCardH, 24);
      ctx.fill();

      let iy = y + L.infoTopPad;
      for (let i = 0; i < infoLines.length; i++) {
        const tag = infoLines[i][0], value = infoLines[i][1];
        const label = tag + '  ';
        ctx.font = fontPx(infoSize, true);
        ctx.fillStyle = accent;
        ctx.fillText(label, M + 28, iy + infoSize);
        const labelW = ctx.measureText(label).width;
        const valueFont = fontPx(infoSize, false);
        const maxValueW = contentW - 56 - labelW;
        ctx.font = valueFont;
        ctx.fillStyle = subColor;
        const vt = fitText(value, ctx, valueFont, maxValueW);
        ctx.fillText(vt, M + 28 + labelW, iy + infoSize);
        iy += infoLineH;
      }
      y += infoCardH + L.infoGap;
    }

    // 正文：完整绘制，不截断
    const bodyFont = fontPx(bodySize, false);
    ctx.font = bodyFont;
    ctx.fillStyle = textColor;
    const finalLineH = bodySize * 1.62;
    const hlSpans = (data.highlights || []).map(function (sp) {
      return { start: sp.start, end: sp.end, color: adjustHighlightColor(sp.color, tpl.dark) };
    });
    for (let i = 0; i < bodyLines.length; i++) {
      drawLineWithHighlights(ctx, bodyLines[i], M, y + bodySize, bodyFont, bodySize, textColor, hlSpans);
      y += finalLineH;
    }

    // ---- 底部：二维码 + 落款（贴底） ----
    const footerY = H - footerH + L.footerOffset;
    const qrSize = L.qrSize;

    if ((data.qrContent || '').trim()) {
      const qrCanvas = makeQrCanvas(data.qrContent.trim(), qrSize - 32);
      if (qrCanvas) {
        const qx = M;
        const qy = footerY + L.qrYOff;
        ctx.fillStyle = '#FFFFFF';
        roundRect(ctx, qx - L.qrCardPad, qy - L.qrCardPad, qrSize + L.qrCardPad * 2, qrSize + L.qrCardPad * 2, 20);
        ctx.fill();
        ctx.drawImage(qrCanvas, qx, qy);
        ctx.font = fontPx(L.qrTipSize, false);
        ctx.fillStyle = tpl.dark ? '#FFFFFF' : '#444444';
        ctx.textAlign = 'center';
        ctx.fillText('扫码查看 / 报名', qx + qrSize / 2, qy + qrSize + L.qrTipGap);
        ctx.textAlign = 'left';
      }
    }

    // Logo：优先自定义，否则默认班徽（等比缩放居中放进方框）
    const rightX = W - M;
    let ry = footerY + L.qrYOff;
    const logo = customLogo || defaultLogo;
    if (logo) {
      const ls = L.logoSize;
      const lx = rightX - ls;
      const sc = Math.min(ls / logo.width, ls / logo.height);
      const dw = logo.width * sc, dh = logo.height * sc;
      ctx.drawImage(logo, lx + (ls - dw) / 2, ry + (ls - dh) / 2, dw, dh);
      ry += ls + 16;
    }

    // 落款单位
    if ((data.issuer || '').trim()) {
      const issuerSize = L.issuerSize;
      const issuerFont = fontPx(issuerSize, true);
      const issuerLines = wrapText(data.issuer, ctx, issuerFont, contentW * 0.9);
      ctx.font = issuerFont;
      ctx.fillStyle = textColor;
      ctx.textAlign = 'right';
      const maxTake = Math.min(2, issuerLines.length);
      for (let i = 0; i < maxTake; i++) {
        ctx.fillText(issuerLines[i], rightX, ry + issuerSize);
        ry += issuerSize * 1.3;
      }
    }

    // 日期
    const now = new Date();
    const dateStr = now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日';
    ctx.font = fontPx(L.dateSize, false);
    ctx.fillStyle = subColor;
    ctx.textAlign = 'right';
    ctx.fillText(dateStr, rightX, ry + L.dateSize);
    ctx.textAlign = 'left';

    return { canvas: canvas, width: W, height: H };
  }

  global.NoticerRenderer = {
    TEMPLATES: TEMPLATES,
    findTemplate: findTemplate,
    renderPoster: renderPoster
  };
})(window);
