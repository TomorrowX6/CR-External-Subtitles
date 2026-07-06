// 字幕解析器：支持 SRT / WebVTT / ASS(SSA)，输出 [{start, end, text}]（秒）
window.CCSubParser = (() => {
  'use strict';

  function toSeconds(h, m, s, frac) {
    const ms = String(frac ?? '0');
    return (+h || 0) * 3600 + (+m) * 60 + (+s) + (+ms) / Math.pow(10, ms.length);
  }

  function cleanText(s) {
    return s
      .replace(/\{\\[^}]*\}/g, '')      // ASS 样式覆盖 {\...}
      .replace(/\{[^}]{0,40}\}/g, '')   // 其它花括号标记
      .replace(/<[^>\n]*>/g, '')        // HTML 标签 <i> <font> <v ...> 等
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
  }

  const TIME_RE = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/;

  function parseSrtVtt(text) {
    const cues = [];
    for (const block of text.split(/\n{2,}/)) {
      const lines = block.split('\n');
      const ti = lines.findIndex(l => l.includes('-->'));
      if (ti === -1) continue;
      const [a, b] = lines[ti].split('-->');
      const ma = a && a.match(TIME_RE);
      const mb = b && b.match(TIME_RE);
      if (!ma || !mb) continue;
      const t = cleanText(lines.slice(ti + 1).join('\n'));
      if (!t) continue;
      cues.push({
        start: toSeconds(ma[1], ma[2], ma[3], ma[4]),
        end: toSeconds(mb[1], mb[2], mb[3], mb[4]),
        text: t
      });
    }
    return cues;
  }

  function parseAss(text) {
    const cues = [];
    let fmt = null;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (/^Format:/i.test(line)) {
        const f = line.slice(line.indexOf(':') + 1).split(',').map(x => x.trim().toLowerCase());
        if (f.includes('start') && f.includes('text')) fmt = f; // 只取 [Events] 的 Format
      } else if (/^Dialogue:/i.test(line)) {
        const f = fmt || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        const si = f.indexOf('start'), ei = f.indexOf('end'), ti = f.indexOf('text');
        if (si < 0 || ei < 0 || ti < 0) continue;
        const parts = line.slice(line.indexOf(':') + 1).trim().split(',');
        if (parts.length <= ti) continue;
        const ms = parts[si] && parts[si].match(TIME_RE);
        const me = parts[ei] && parts[ei].match(TIME_RE);
        if (!ms || !me) continue;
        const t = cleanText(
          parts.slice(ti).join(',').replace(/\\N/gi, '\n').replace(/\\h/g, ' ')
        );
        if (!t) continue;
        cues.push({
          start: toSeconds(ms[1], ms[2], ms[3], ms[4]),
          end: toSeconds(me[1], me[2], me[3], me[4]),
          text: t
        });
      }
    }
    return cues;
  }

  function parse(text) {
    if (!text) return [];
    const normalized = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    let cues;
    if (/^\s*\[Script Info\]/im.test(normalized) || /^Dialogue:/m.test(normalized)) {
      cues = parseAss(normalized);
    } else {
      cues = parseSrtVtt(normalized);
    }
    cues.sort((x, y) => x.start - y.start);
    return cues;
  }

  // 从字幕文件名提取集数（动画字幕组命名花样多，按可靠度排序尝试）
  function extractEpisode(name) {
    const n = name.replace(/\.[^.]+$/, '');
    const pats = [
      /\[(\d{1,3})(?:v\d)?\]/,                        // [01] / [01v2]
      /第\s*(\d{1,3})\s*[话話集]/,                     // 第01话
      /\bS\d{1,3}\s*[._-]?\s*EP?(\d{1,3})\b/i,        // S02E13
      /(?:\bE|\bEP|Episode[\s._-]*)(\d{1,3})\b/i,     // E01 / EP01
      /[-–—]\s*(\d{1,3})(?:v\d)?\s*(?:[[(．.\s]|$)/,  // Title - 01 [1080p]
      /(?:^|[\s._-])(\d{2})(?:[\s._-]|$)/             // 独立两位数字
    ];
    for (const re of pats) {
      const m = n.match(re);
      if (m) {
        const num = parseInt(m[1], 10);
        // 排除分辨率等噪声（720/1080/2160 已被 <600 排除）
        if (num >= 0 && num < 600 && ![480, 576].includes(num)) return num;
      }
    }
    return null;
  }

  // 简繁变体打分：3=匹配偏好 1=未标注 0=相反变体
  function variantScore(name, langs) {
    const simp = /chs|jpsc|gb2312|gbk|简/i.test(name) || /(?:^|[._\-[])sc(?:[._\-\]]|$)/i.test(name);
    const trad = /cht|jptc|big5|繁/i.test(name) || /(?:^|[._\-[])tc(?:[._\-\]]|$)/i.test(name);
    if (!simp && !trad) return 1;
    const wantTrad = (langs && langs[0]) === 'zh-tw';
    if (wantTrad) return trad ? 3 : 0;
    return simp ? 3 : 0;
  }

  return { parse, extractEpisode, variantScore };
})();
