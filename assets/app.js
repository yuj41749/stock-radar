/* =========================================================
   주식 레이더 — 대시보드 스크립트
   data/market.json 을 읽어 화면을 그린다. (의존성 없음)
   ========================================================= */
(() => {
  'use strict';

  const DATA_URL = 'data/market.json';
  const THEME_KEY = 'stock-radar-theme';
  const CAL_COLORS = {
    economicIndicators: '#5a8dff',
    holiday: '#ff5263',
    expiration: '#f5b544',
    earnings: '#4ee0a8',
    dividends: '#b98cff',
    ipo: '#ff9d4d',
  };

  const state = {
    data: null,
    flowMarket: 'KOSPI',
    sectorMarket: 'KOSPI',
    riseOnly: false,
    sectorQuery: '',
    heatKind: 'industries',
    overnightSort: 'group',
    calRange: 'month',
    calCats: new Set(['economicIndicators', 'holiday', 'expiration', 'earnings']),
    calSelected: null,
    discCat: 'all',
    sort: {},
    searchIndex: -1,
    openCode: null,
  };

  /* ---------------- 유틸 ---------------- */
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const isNum = (n) => n !== null && n !== undefined && !Number.isNaN(Number(n));
  const nf = (n, digits = 0) => Number(n).toLocaleString('ko-KR', {
    maximumFractionDigits: digits, minimumFractionDigits: digits,
  });

  function fmtPrice(n, digits) {
    if (!isNum(n)) return '—';
    const abs = Math.abs(n);
    const d = digits !== undefined ? digits : (abs >= 1000 ? 0 : abs < 10 ? 2 : 1);
    return nf(n, d);
  }

  function fmtIndex(n, digits = 2) {
    if (!isNum(n)) return '—';
    return nf(n, digits);
  }

  function fmtPct(n, withSign = true) {
    if (!isNum(n)) return '—';
    const sign = withSign && n > 0 ? '+' : '';
    return `${sign}${nf(n, 2)}%`;
  }

  function fmtChange(n, digits = null) {
    if (!isNum(n)) return '—';
    const sign = n > 0 ? '+' : n < 0 ? '−' : '';
    const d = digits !== null ? digits : Math.abs(n) >= 100 ? 0 : 2;
    return `${sign}${nf(Math.abs(n), d)}`;
  }

  function fmtMoney(won) {
    if (!isNum(won)) return '—';
    const abs = Math.abs(won);
    const sign = won < 0 ? '−' : '';
    if (abs >= 1e12) {
      const jo = abs / 1e12;
      if (jo >= 100) return `${sign}${nf(jo, 1)}조`;
      const whole = Math.floor(jo);
      const eok = Math.round((abs - whole * 1e12) / 1e8);
      return eok > 0 ? `${sign}${whole}조 ${nf(eok)}억` : `${sign}${whole}조`;
    }
    if (abs >= 1e8) return `${sign}${nf(Math.round(abs / 1e8))}억`;
    if (abs >= 1e4) return `${sign}${nf(Math.round(abs / 1e4))}만`;
    return `${sign}${nf(Math.round(abs))}`;
  }

  function fmtVolume(n) {
    if (!isNum(n)) return '—';
    if (n >= 1e8) return `${nf(n / 1e8, 2)}억주`;
    if (n >= 1e4) return `${nf(n / 1e4, 1)}만주`;
    return `${nf(n)}주`;
  }

  function fmtEok(won) {
    if (!isNum(won)) return '—';
    return `${nf(Math.abs(won) / 1e8, 0)}억`;
  }

  const cls = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : 'flat');

  function marketStatusLabel(status) {
    if (!status) return '—';
    const s = String(status).toUpperCase();
    if (s === 'OPEN') return '장중';
    if (s === 'CLOSE' || s === 'CLOSED') return '장마감';
    if (s === 'PREOPEN' || s === 'BEFORE') return '장전';
    return status;
  }

  function todayISO() {
    const d = new Date();
    const tz = new Date(d.getTime() + (9 * 60 + d.getTimezoneOffset()) * 60000);
    return tz.toISOString().slice(0, 10);
  }

  function asOfTime(v) {
    if (!v) return '';
    const s = String(v);
    if (s.includes('T')) return s.slice(11, 16);
    if (/^\d{12,14}$/.test(s)) return `${s.slice(8, 10)}:${s.slice(10, 12)}`;
    return '';
  }

  function dateLabel(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = ['일', '월', '화', '수', '목', '금', '토'][dt.getUTCDay()];
    return { date: `${m}월 ${d}일`, dow, full: `${y}.${m}.${d}`, y, m, d };
  }

  const shortDate = (iso) => {
    if (!iso) return '—';
    const [, m, d] = iso.split('-').map(Number);
    return `${m}/${d}`;
  };

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('is-show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('is-show'), 2200);
  }

  function svgEl(html) {
    const wrap = document.createElement('div');
    wrap.innerHTML = html;
    return wrap.firstElementChild;
  }

  /* ---------------- 테마 ---------------- */
  function applyTheme(theme, persist = true) {
    document.documentElement.setAttribute('data-theme', theme);
    $('#themeBtn').textContent = theme === 'dark' ? '🌙' : '☀️';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#070a0f' : '#f3f5f9');
    if (persist) localStorage.setItem(THEME_KEY, theme);
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    applyTheme(saved === 'light' ? 'light' : 'dark', false);
  }

  /* ---------------- 데이터 ---------------- */
  async function loadData(bust = false) {
    const url = bust ? `${DATA_URL}?t=${Date.now()}` : DATA_URL;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  /* ---------------- 차트 ---------------- */
  function sparkline(values, opts = {}) {
    const w = opts.width || 72;
    const h = opts.height || 24;
    const pad = 2;
    const nums = (values || []).filter(isNum).map(Number);
    if (nums.length < 2) return el('span', { class: 'spark' });
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const span = max - min || 1;
    const step = (w - pad * 2) / (nums.length - 1);
    const y = (v) => h - pad - ((v - min) / span) * (h - pad * 2);
    let d = '';
    nums.forEach((v, i) => {
      d += `${i === 0 ? 'M' : 'L'}${(pad + i * step).toFixed(2)},${y(v).toFixed(2)}`;
    });
    const last = nums[nums.length - 1];
    const color = opts.color || (last >= nums[0] ? 'var(--up)' : 'var(--down)');
    const area = opts.area === false ? '' : `${d}L${(w - pad).toFixed(2)},${h}L${pad},${h}Z`;
    const refIdx = opts.refIndex;
    let refLine = '';
    if (refIdx !== undefined && refIdx !== null && nums[refIdx] !== undefined) {
      refLine = `<line class="ref" x1="${pad}" y1="${y(nums[refIdx]).toFixed(2)}" x2="${w - pad}" y2="${y(nums[refIdx]).toFixed(2)}"/>`;
    }
    return svgEl(
      `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">` +
      (area ? `<path class="area" d="${area}" fill="${color}"/>` : '') +
      `<path class="line" d="${d}" stroke="${color}" vector-effect="non-scaling-stroke"/>` + refLine + `</svg>`
    );
  }

  function renderTrendChart(history, latestDate) {
    const host = $('#trendChart');
    host.innerHTML = '';
    if (!history || !history.length) {
      host.append(el('div', { class: 'data-error', text: '추이 데이터가 없습니다.' }));
      return;
    }
    const rows = history.slice(-10);
    const series = [
      { key: 'foreign', color: 'var(--up)' },
      { key: 'institution', color: 'var(--brand)' },
      { key: 'individual', color: 'var(--gold)' },
    ];
    let maxAbs = 1;
    for (const r of rows) for (const s of series) maxAbs = Math.max(maxAbs, Math.abs(r[s.key] || 0));
    const W = Math.max(300, Math.round(host.clientWidth || 620)), H = 210;
    const padL = 4, padR = 4, top = 10, bottom = 26;
    const midY = (top + (H - bottom)) / 2;
    const half = (H - bottom - top) / 2 - 4;
    const slot = (W - padL - padR) / rows.length;
    const barW = Math.max(4, Math.min(11, (slot - 10) / 3));
    const parts = [`<line x1="${padL}" y1="${midY}" x2="${W - padR}" y2="${midY}" stroke="currentColor" stroke-opacity="0.15"/>`];
    rows.forEach((r, i) => {
      const cx = padL + slot * i + slot / 2;
      series.forEach((s, si) => {
        const v = r[s.key] || 0;
        const h = Math.max(1.2, (Math.abs(v) / maxAbs) * half);
        const x = cx - (barW * 3 + 6) / 2 + si * (barW + 2);
        const y = v >= 0 ? midY - h : midY;
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${s.color}" fill-opacity="${r.date === latestDate ? '0.95' : '0.55'}">` +
          `<title>${r.date} ${s.key === 'foreign' ? '외국인' : s.key === 'institution' ? '기관' : '개인'} ${Math.round(v / 1e8).toLocaleString('ko-KR')}억</title></rect>`
        );
      });
      if (rows.length <= 10) {
        const [, mm, dd] = r.date.split('-');
        parts.push(`<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="9.5" fill="currentColor" fill-opacity="0.45">${Number(mm)}/${Number(dd)}</text>`);
      }
    });
    host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 순매수 추이 막대 그래프" style="color: var(--text)">${parts.join('')}</svg>`;
  }

  function renderIntradayChart() {
    const host = $('#intradayChart');
    const market = state.flowMarket === 'FUTURES' ? 'KOSPI' : state.flowMarket;
    const points = (state.data.intraday_flow || {})[market] || [];
    host.innerHTML = '';
    if (!points.length) {
      host.append(el('div', { class: 'data-error', text: '장중 수급 흐름 데이터를 불러오지 못했어요.' }));
      $('#flowIntradaySub').textContent = '투자자별 누적 순매수 · 단위 억원';
      return;
    }
    $('#flowIntradaySub').textContent =
      `${points[0].time} ~ ${points[points.length - 1].time} 누적 순매수 · 단위 억원`;
    const series = [
      { key: 'foreign', color: 'var(--up)', label: '외국인' },
      { key: 'institution', color: 'var(--brand)', label: '기관' },
      { key: 'individual', color: 'var(--gold)', label: '개인' },
    ];
    let min = 0, max = 0;
    for (const p of points) for (const s of series) {
      const v = (p[s.key] || 0) / 1e8;
      min = Math.min(min, v); max = Math.max(max, v);
    }
    const pad = (max - min) * 0.12 || 1;
    min -= pad; max += pad;
    const W = Math.max(320, Math.round(host.clientWidth || 900)), H = 260;
    const padL = 52, padR = 12, top = 12, bottom = 26;
    const x = (i) => padL + (i / Math.max(1, points.length - 1)) * (W - padL - padR);
    const y = (v) => top + ((max - v) / (max - min)) * (H - top - bottom);
    const parts = [];
    const gridN = 4;
    for (let i = 0; i <= gridN; i++) {
      const gy = top + (i / gridN) * (H - top - bottom);
      const val = max - (i / gridN) * (max - min);
      parts.push(`<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${W - padR}" y2="${gy.toFixed(1)}" stroke="currentColor" stroke-opacity="0.07"/>`);
      parts.push(`<text x="${padL - 8}" y="${(gy + 3).toFixed(1)}" text-anchor="end" font-size="9.5" fill="currentColor" fill-opacity="0.42">${nf(val, 0)}</text>`);
    }
    const zeroY = y(0);
    parts.push(`<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${W - padR}" y2="${zeroY.toFixed(1)}" stroke="currentColor" stroke-opacity="0.25" stroke-dasharray="3 3"/>`);
    for (const s of series) {
      let d = '';
      points.forEach((p, i) => {
        const v = (p[s.key] || 0) / 1e8;
        d += `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      });
      parts.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"/>`);
    }
    // x축 라벨
    const ticks = 5;
    for (let i = 0; i < ticks; i++) {
      const idx = Math.round((i / (ticks - 1)) * (points.length - 1));
      parts.push(`<text x="${x(idx).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="9.5" fill="currentColor" fill-opacity="0.45">${points[idx].time}</text>`);
    }
    const svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="장중 투자자별 누적 순매수" style="color: var(--text)">${parts.join('')}` +
      `<line id="flowCursor" x1="0" y1="${top}" x2="0" y2="${H - bottom}" stroke="currentColor" stroke-opacity="0" stroke-width="1"/></svg>`;
    host.innerHTML = svg;
    const svgNode = host.firstElementChild;
    const cursor = svgNode.querySelector('#flowCursor');
    const tip = el('div', { class: 'chart-tip' });
    host.append(tip);
    const move = (ev) => {
      const rect = svgNode.getBoundingClientRect();
      const rel = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const i = Math.round(rel * (points.length - 1));
      const p = points[i];
      if (!p) return;
      cursor.setAttribute('x1', x(i));
      cursor.setAttribute('x2', x(i));
      cursor.setAttribute('stroke-opacity', '0.25');
      tip.innerHTML = `<b>${p.time}</b><br>` + series.map((s) =>
        `<span style="color:${s.color}">●</span> ${s.label} <b>${nf((p[s.key] || 0) / 1e8, 0)}억</b>`).join('<br>');
      tip.style.left = `${(x(i) / W) * rect.width}px`;
      tip.style.top = `${(top / H) * rect.height + 8}px`;
      tip.classList.add('is-show');
    };
    svgNode.addEventListener('pointermove', move);
    svgNode.addEventListener('pointerleave', () => {
      tip.classList.remove('is-show');
      cursor.setAttribute('stroke-opacity', '0');
    });
  }

  /* ---------------- 렌더: 메타 ---------------- */
  function renderMeta() {
    const meta = state.data.meta || {};
    const td = meta.trading_date;
    const label = td ? dateLabel(td) : null;
    const gen = (meta.generated_at || '').slice(11, 16);
    $('#updateText').innerHTML = '';
    $('#updateText').append(
      el('b', { text: '기준일' }), ' ',
      `${label ? `${label.full} (${label.dow})` : '—'} · `,
      el('b', { text: '갱신' }), ` ${gen || '—'} KST`
    );
    const right = $('#metaRight');
    right.innerHTML = '';
    const refDate = meta.reference_20h_date;
    right.append(el('span', { text: `20:00 기준 ${refDate ? shortDate(refDate) : '—'}` }));
    if ((meta.errors || []).length) {
      right.append(el('span', { style: 'color:var(--gold)', text: `수집 오류 ${meta.errors.length}건` }));
    }

    const pill = $('#marketStatusPill');
    const kospiStatus = (meta.market_status || {}).kospi;
    pill.textContent = marketStatusLabel(kospiStatus);
    pill.className = `status-pill ${String(kospiStatus).toUpperCase() === 'OPEN' ? 'is-open' : 'is-closed'}`;

    $('#footNote').textContent = meta.disclaimer || '';
    const src = (meta.sources || []).join(' · ');
    $('#footSrc').textContent = src ? `데이터: ${src}` : '';

    renderTicker();
  }

  function renderTicker() {
    const host = $('#ticker');
    host.innerHTML = '';
    const m = state.data.market || {};
    const entries = [
      { name: '코스피', item: m.kospi, index: true },
      { name: '코스닥', item: m.kosdaq, index: true },
    ];
    for (const it of (state.data.overnight || {}).items || []) entries.push({ name: it.label, item: it });
    for (const e of entries) {
      const it = e.item || {};
      const pct = isNum(it.change_rate) ? it.change_rate : it.since_20h_pct;
      host.append(el('span', { class: 'tick' },
        el('span', { class: 'tick-name', text: e.name }),
        el('span', { class: 'tick-val', text: e.index ? fmtIndex(it.price) : fmtPrice(it.price, it.digits) }),
        el('span', { class: `tick-chg ${cls(pct)}`, text: fmtPct(pct) })
      ));
    }
  }

  /* ---------------- 렌더: 수급 동향 ---------------- */
  function renderFlow() {
    const payload = state.data.investor && state.data.investor[state.flowMarket];
    const latest = payload && payload.latest;
    const cards = $('#investorCards');
    cards.innerHTML = '';

    if (!latest) {
      cards.append(el('div', { class: 'data-error', text: '이 시장의 수급 데이터를 불러오지 못했어요.' }));
    } else {
      const items = [
        { key: 'individual', label: '개인', icon: '🙋' },
        { key: 'foreign', label: '외국인', icon: '🌍' },
        { key: 'institution', label: '기관', icon: '🏦' },
      ];
      for (const it of items) {
        const row = latest[it.key] || { net: null, buy: null, sell: null };
        const c = cls(row.net);
        cards.append(
          el('div', { class: `inv-card ${c}` },
            el('div', { class: 'inv-label' }, `${it.icon} ${it.label} 순매수`),
            el('div', { class: `inv-value ${c}`, text: fmtMoney(row.net) }),
            el('div', { class: 'inv-sub' },
              el('span', {}, '매수 ', el('b', { text: fmtMoney(row.buy) })),
              el('span', {}, '매도 ', el('b', { text: fmtMoney(row.sell) }))
            )
          )
        );
      }
    }

    renderBreadth();
    renderTrendChart(payload && payload.history, latest && latest.date);
    renderBreakdown(latest);
    renderNetBuyTables();
    renderIntradayChart();
  }

  function renderBreadth() {
    const host = $('#breadthStrip');
    host.innerHTML = '';
    const b = (state.data.market || {}).breadth || {};
    for (const [key, label] of [['KOSPI', '코스피'], ['KOSDAQ', '코스닥']]) {
      const d = b[key] || {};
      const total = (d.rising || 0) + (d.falling || 0) + (d.unchanged || 0) || 1;
      const bar = el('div', { class: 'breadth-bar' });
      bar.append(
        el('i', { class: 'r', style: `width:${((d.rising || 0) / total) * 100}%` }),
        el('i', { class: 'u', style: `width:${((d.unchanged || 0) / total) * 100}%` }),
        el('i', { class: 'f', style: `width:${((d.falling || 0) / total) * 100}%` })
      );
      host.append(el('div', { class: 'breadth' },
        el('span', { class: 'breadth-title', text: label }),
        el('span', { class: 'breadth-item up' }, '▲', el('b', { text: nf(d.rising || 0) })),
        el('span', { class: 'breadth-item down' }, '▼', el('b', { text: nf(d.falling || 0) })),
        bar,
        el('span', { class: 'breadth-item' }, '상한가 ', el('b', { class: 'up', text: nf(d.upper || 0) })),
        el('span', { class: 'breadth-item' }, '하한가 ', el('b', { class: 'down', text: nf(d.lower || 0) }))
      ));
    }
  }

  function renderBreakdown(latest) {
    const host = $('#institutionBreakdown');
    host.innerHTML = '';
    const detail = (latest && latest.institution_detail) || [];
    if (!detail.length) {
      host.append(el('li', { class: 'hint', text: '기관 세부 데이터가 없습니다.' }));
      return;
    }
    const maxAbs = Math.max(...detail.map((d) => Math.abs(d.net || 0)), 1);
    for (const d of detail) {
      const net = d.net || 0;
      const c = cls(net);
      const w = Math.max(2, (Math.abs(net) / maxAbs) * 46);
      const bar = el('span', { class: c });
      bar.style.width = `${w}%`;
      bar.style.left = net >= 0 ? '50%' : `${50 - w}%`;
      host.append(
        el('li', {},
          el('span', { class: 'bd-label', text: d.label }),
          el('span', { class: 'bd-bar' }, bar),
          el('span', { class: `bd-val ${c}`, text: fmtMoney(net) })
        )
      );
    }
  }

  function renderNetBuyTables() {
    const market = state.flowMarket;
    const payload = (state.data.ranking && state.data.ranking[market]) || {};
    const marketName = market === 'KOSPI' ? '코스피' : market === 'KOSDAQ' ? '코스닥' : '선물';
    $('#foreignSub').textContent = marketName;
    $('#instSub').textContent = marketName;

    if (market === 'FUTURES') {
      const msg = '선물 시장은 종목별 순매수 순위를 제공하지 않아요. 투자자별 금액은 위 카드에서 확인하세요.';
      for (const sel of ['#foreignTable', '#instTable']) {
        const t = $(sel);
        t.innerHTML = '';
        t.append(el('tbody', {}, el('tr', { class: 'empty-row' }, el('td', { colspan: 5, text: msg }))));
      }
      return;
    }

    renderStockTable($('#foreignTable'), payload.foreign_net_buy, {
      empty: '외국인 순매수 상위 데이터가 없습니다.',
      cols: ['현재가', '등락률', '거래대금'],
    });
    renderStockTable($('#instTable'), payload.institution_net_buy, {
      empty: '기관 순매수 상위 데이터가 없습니다.',
      cols: ['현재가', '등락률', '거래대금'],
    });
  }

  /** 공통 종목 표 (수급용) */
  function renderStockTable(table, rows, opts = {}) {
    table.classList.add('dense');
    const cols = opts.cols || ['현재가', '등락률', '거래대금'];
    table.innerHTML = '';
    const thead = el('thead', {}, el('tr', {},
      el('th', { text: '#' }),
      el('th', { text: '종목명' }),
      cols.map((c) => el('th', { class: 'num', text: c }))
    ));
    const tbody = el('tbody');
    if (!rows || rows.length === 0) {
      tbody.append(el('tr', { class: 'empty-row' }, el('td', { colspan: cols.length + 2, text: opts.empty || '데이터가 없습니다.' })));
    } else {
      rows.forEach((r, i) => {
        const c = cls(r.change_rate);
        const tr = el('tr', { onclick: () => openDrawer(r.code) },
          el('td', { class: 'rank', text: String(i + 1) }),
          el('td', {},
            el('span', { class: 'name-cell' },
              el('span', { text: r.name || '—' }),
              r.market ? el('span', { class: 'mkt-tag', text: r.market === 'KOSPI' ? 'KP' : 'KD' }) : null
            )
          )
        );
        for (const cName of cols) {
          if (cName === '현재가') tr.append(el('td', { class: 'num mono', text: fmtPrice(r.price) }));
          else if (cName === '등락률') tr.append(el('td', { class: `num mono ${c}`, text: fmtPct(r.change_rate) }));
          else if (cName === '거래대금') tr.append(el('td', { class: 'num', text: fmtMoney(r.value) }));
          else if (cName === '거래량') tr.append(el('td', { class: 'num', text: fmtVolume(r.volume) }));
          else if (cName === '시가총액') tr.append(el('td', { class: 'num', text: fmtMoney(r.market_cap) }));
        }
        tbody.append(tr);
      });
    }
    table.append(thead, tbody);
  }

  /* ---------------- 렌더: 오늘의 주도테마 · 주도주 ---------------- */
  function leadingData() {
    const L = state.data.leaders || {};
    return {
      themes: L.themes || [],
      stocks: L.stocks || [],
      filter: L.filter || {},
      reviewed: L.reviewed || 0,
      asOf: L.as_of || null,
    };
  }

  /** 대장주/2등주/3위 이하 공통 칩 (누르면 상세 드로어) */
  function pickChip(stock, role, rankLabel) {
    if (!stock) return null;
    const label = role === 'leader' ? '대장주' : role === 'second' ? '2등주' : rankLabel || '종목';
    return el('button', {
      class: `lt-pick is-${role || 'other'}`, type: 'button',
      title: `${stock.name} · 현재가 ${fmtPrice(stock.price)} · 거래대금 ${fmtMoney(stock.value)} · 시총 ${fmtMoney(stock.market_cap)}`,
      onclick: () => openDrawer(stock.code),
    },
      el('span', { class: 'tag', text: label }),
      el('span', { class: 'pk-name', text: stock.name || '—' }),
      el('span', { class: `pk-rate ${cls(stock.change_rate)}`, text: fmtPct(stock.change_rate) }),
      el('span', { class: 'pk-val', text: fmtMoney(stock.value) })
    );
  }

  function themeLeadCard(t, i) {
    const c = cls(t.change_rate);
    return el('div', { class: `lt-card ${i === 0 ? 'is-top' : ''}` },
      el('div', { class: 'lt-top' },
        el('span', { class: 'lt-rank', text: String(i + 1) }),
        el('span', { class: 'lt-name', title: t.name || '', text: t.name || '—' }),
        el('span', { class: `lt-rate ${c}`, text: fmtPct(t.change_rate) })
      ),
      el('div', { class: 'lt-meta' },
        el('span', { text: `상승 ${nf(t.rising || 0)} · 하락 ${nf(t.falling || 0)}` }),
        el('span', { text: `거래대금 ${fmtMoney(t.value)}` }),
        isNum(t.valid) ? el('span', { text: `유효 ${nf(t.valid)}종목` }) : null,
        isNum(t.turnover) ? el('span', { text: `수급집중 ${nf(t.turnover, 1)}%` }) : null,
        isNum(t.score) ? el('span', { class: 'lt-score', text: `점수 ${nf(t.score, 1)}` }) : null
      ),
      el('div', { class: 'lt-picks' },
        pickChip(t.leader, 'leader') || el('span', { class: 'lt-empty', text: '유효 종목 없음' }),
        pickChip(t.second, 'second')
      )
    );
  }

  function renderLeaderTable(table, stocks)  {
    table.classList.add('dense');
    table.innerHTML = '';
    const cols = ['현재가', '등락률', '거래대금', '소속 테마', '상한가 · 20시'];
    table.append(el('thead', {}, el('tr', {},
      el('th', { text: '#' }),
      el('th', { text: '종목명' }),
      cols.map((name) => el('th', { class: 'num', text: name }))
    )));
    const tbody = el('tbody');
    if (!stocks.length) {
      tbody.append(el('tr', { class: 'empty-row' },
        el('td', { colspan: cols.length + 2, text: '오늘은 조건(상승률·거래대금)을 모두 넘긴 주도주가 없습니다.' })));
    }
    stocks.forEach((s, i) => {
      const themes = s.themes || [];
      const themeName = themes[0] || s.industry || '—';
      const extra = themes.length > 1 ? ` +${themes.length - 1}` : '';
      const tail = s.upper_at
        ? el('span', { class: 'badge gold', text: `상한 ${s.upper_at}` })
        : (isNum(s.since_20h_pct)
            ? el('span', { class: cls(s.since_20h_pct), text: `20시 ${fmtPct(s.since_20h_pct)}` })
            : span('', '—'));
      tbody.append(el('tr', { onclick: () => openDrawer(s.code) },
        el('td', { class: 'rank', text: String(i + 1) }),
        el('td', {},
          el('span', { class: 'name-cell' },
            el('span', { text: s.name || '—' }),
            s.market ? el('span', { class: 'mkt-tag', text: s.market === 'KOSPI' ? 'KP' : 'KD' }) : null
          )
        ),
        el('td', { class: 'num mono', text: fmtPrice(s.price) }),
        el('td', { class: `num mono ${cls(s.change_rate)}`, text: fmtPct(s.change_rate) }),
        el('td', { class: 'num', text: fmtMoney(s.value) }),
        el('td', { class: 'theme-cell', title: themes.join(' · ') || s.industry || '', text: `${themeName}${extra}` }),
        el('td', { class: 'num' }, tail)
      ));
    });
    table.append(tbody);
  }

  function renderTodayBlock(hostId) {
    const host = $('#' + hostId);
    if (!host) return;
    host.innerHTML = '';
    const { themes, stocks, filter, reviewed, asOf } = leadingData();
    if (!themes.length && !stocks.length) {
      host.append(el('div', { class: 'data-error', text: '주도테마·주도주 데이터를 불러오지 못했어요.' }));
      return;
    }

    host.append(el('div', { class: 'today-sub-head' },
      el('h4', {}, `오늘의 주도테마 `, el('span', { class: 'badge live', text: `TOP ${themes.length}` })),
      el('span', { class: 'card-sub', text: [asOf ? `${kstTime(asOf)} 기준` : '', filter.theme_score || ''].filter(Boolean).join(' · ') })
    ));
    const grid = el('div', { class: 'today-themes' });
    themes.forEach((t, i) => grid.append(themeLeadCard(t, i)));
    host.append(grid);

    host.append(el('div', { class: 'today-sub-head second' },
      el('h4', {}, '오늘의 주도주 ', el('span', { class: 'badge live', text: `${stocks.length}종목` })),
      el('span', { class: 'card-sub', text: (filter.leader && filter.leader.label) || '' })
    ));
    const wrap = el('div', { class: 'table-wrap' });
    const table = el('table', { class: 'data-table' });
    renderLeaderTable(table, stocks);
    wrap.append(table);
    host.append(wrap);

    const notes = [];
    if (filter.stock && filter.stock.label) {
      notes.push(`잡주 제외: ${filter.stock.label}${reviewed ? ` (대상 ${nf(reviewed)}종목)` : ''}`);
    }
    if (filter.relaxed) notes.push('오늘은 거래대금 500억 기준을 넘는 종목이 5개 미만이라 300억으로 완화했습니다.');
    if (notes.length) host.append(el('p', { class: 'hint', text: notes.join(' · ') }));
  }

  function renderTodayBlocks() {
    renderTodayBlock('todayBlock');
    renderTodayBlock('sectorTodayBlock');
  }

  /* ---------------- 렌더: 시장종합 ---------------- */
  function quoteCard(item, opts = {}) {
    if (!item) {
      return el('div', { class: 'quote' },
        el('div', { class: 'quote-name', text: opts.name || '—' }),
        el('div', { class: 'quote-price quote-empty', text: '—' }),
        el('div', { class: 'quote-delta flat', text: '데이터 없음' })
      );
    }
    const c = cls(item.change_rate);
    const node = el('div', { class: `quote ${item.market_status === 'OPEN' ? 'is-live' : ''}` },
      el('div', { class: 'quote-name' },
        el('span', { text: opts.name || item.name || '—' }),
        opts.badge ? el('span', { class: 'mkt-tag', text: opts.badge }) : null
      ),
      el('div', { class: 'quote-price', text: opts.index ? fmtIndex(item.price) : fmtPrice(item.price, opts.digits) }),
      el('div', { class: `quote-delta ${c}`, text: `${fmtChange(item.change, opts.index ? 2 : null)} (${fmtPct(item.change_rate)})` }),
      el('div', { class: 'quote-foot' },
        el('span', { text: marketStatusLabel(item.market_status) }),
        el('span', { text: opts.foot || kstTime(item.as_of) })
      )
    );
    if (opts.spark && opts.spark.length > 1) {
      node.append(sparkline(opts.spark, { width: 70, height: 24, area: false }));
    }
    return node;
  }

  function renderMarket() {
    const m = state.data.market || {};
    const grid = $('#domesticQuotes');
    grid.innerHTML = '';
    const overnight = ((state.data.overnight || {}).items || []);
    const nq = overnight.find((x) => x.key === 'nq');
    const es = overnight.find((x) => x.key === 'es');
    grid.append(
      quoteCard(m.kospi, { name: '코스피', index: true }),
      quoteCard(m.kosdaq, { name: '코스닥', index: true }),
      quoteCard(m.kospi200, { name: '코스피200', index: true }),
      quoteCard(m.kospi200_futures, { name: '코스피200 선물', badge: 'FUT', index: true }),
      quoteCard(m.fx_usd_krw, { name: '원/달러', index: true }),
      quoteCard(nq, { name: '나스닥100 선물', index: true, spark: (nq || {}).spark, digits: 2 })
    );

    const us = $('#usQuotes');
    us.innerHTML = '';
    us.append(
      quoteCard((m.us || {}).nasdaq, { name: '나스닥 종합', index: true }),
      quoteCard((m.us || {}).sp500, { name: 'S&P 500', index: true }),
      quoteCard((m.us || {}).dow, { name: '다우존스', index: true }),
      quoteCard((m.us || {}).sox, { name: '필라델피아 반도체', index: true })
    );
    const sox = (m.us || {}).sox;
    $('#usNote').textContent = sox && sox.as_of ? `기준 ${sox.as_of.slice(5, 16).replace('T', ' ')}` : '';

    renderLeaders();
    renderOvernight();
    renderBrief();

    const kospiExtra = (m.kospi && m.kospi.extra) || {};
    if (kospiExtra.risingCount !== undefined) {
      $('#marketNote').textContent =
        `코스피 상승 ${nf(m.breadth?.KOSPI?.rising || kospiExtra.risingCount)} · 하락 ${nf(m.breadth?.KOSPI?.falling || 0)} 종목`;
    }
  }

  function renderLeaders() {
    const host = $('#leaders');
    host.innerHTML = '';
    const tracked = state.data.tracked || [];
    const list = tracked.filter((s) => s.code === '005930' || s.code === '000660');
    const fallback = (state.data.market || {}).leaders || [];
    const items = list.length ? list : fallback;
    if (!items.length) {
      host.append(el('div', { class: 'data-error', text: '대표 종목 데이터를 불러오지 못했어요.' }));
      return;
    }
    const refDates = items.map((s) => s.ref_date).filter(Boolean);
    $('#leadersRef').textContent = refDates.length ? `기준 ${shortDate(refDates[0])} 20:00 NXT 종가` : '';
    for (const s of items) {
      const c = cls(s.change_rate);
      const since = cls(s.since_20h_pct);
      host.append(el('div', { class: 'leader', onclick: () => openDrawer(s.code) },
        el('div', { class: 'leader-name' }, s.name || '—'),
        el('div', { class: 'leader-price', text: fmtPrice(s.price) }),
        el('div', { class: `leader-rate ${c}`, text: `${fmtChange(s.change)} (${fmtPct(s.change_rate)})` }),
        s.spark && s.spark.length > 1 ? sparkline(s.spark, { width: 240, height: 26, area: false, color: c === 'up' ? 'var(--up)' : 'var(--down)' }) : null,
        el('div', { class: 'leader-meta' },
          el('span', {}, 'NXT ', el('b', { class: c, text: fmtPrice((s.nxt || {}).price) })),
          s.close_2000 ? el('span', {}, `20:00 종가 ${fmtPrice(s.close_2000)}` ) : null,
          isNum(s.since_20h_pct) ? el('span', { class: `badge ${since}` }, `20시 대비 ${fmtPct(s.since_20h_pct)}`) : null,
          el('span', { text: `거래대금 ${fmtMoney(s.value)}` })
        )
      ));
    }
  }

  function renderOvernight() {
    const host = $('#overnightList');
    host.innerHTML = '';
    const items = [...(((state.data.overnight || {}).items) || [])];
    if (!items.length) {
      host.append(el('div', { class: 'data-error', text: '야간 지표를 불러오지 못했어요.' }));
      return;
    }
    if (state.overnightSort === 'move') {
      items.sort((a, b) => Math.abs(b.since_20h_pct || b.change_rate || 0) - Math.abs(a.since_20h_pct || a.change_rate || 0));
    }
    for (const it of items) {
      const move = isNum(it.since_20h_pct) ? it.since_20h_pct : it.change_rate;
      const refLabel = it.ref_kind === '20h' ? (it.ref_label || '20:00') : '전일 종가';
      const m = cls(move);
      host.append(el('div', {
        class: `overnight-row ${it.ref_kind === '20h' ? 'is-20h' : ''}`,
        title: `${it.source || ''} · ${refLabel} 기준`,
      },
        el('div', { class: 'on-name' },
          el('b', { text: it.label }),
          el('span', {}, `${it.session_label || '—'}${kstTime(it.as_of) ? ` · ${kstTime(it.as_of)}` : ''}`)
        ),
        el('div', { class: 'on-price', text: fmtPrice(it.price, it.digits) }),
        el('div', { class: 'on-move' },
          el('b', { class: m, text: fmtPct(move) }),
          el('small', { text: refLabel })
        ),
        it.spark && it.spark.length > 1
          ? el('div', { class: 'on-spark' }, sparkline(it.spark, { width: 72, height: 24, area: false, color: m === 'up' ? 'var(--up)' : 'var(--down)' }))
          : el('div', { class: 'on-spark' })
      ));
    }
    const ref = (state.data.overnight || {}).reference;
    $('#overnightHint').textContent =
      `‘20:00 대비’는 한국장 마감 시각(20:00 KST)의 마지막 체결가 대비 현재가입니다. ` +
      `미국 현물 지수처럼 20:00에 거래가 없는 지표는 전일 종가 대비로 표시합니다.` +
      (ref ? ` (직전 20:00: ${ref.replace('T', ' ').slice(5, 16)})` : '');
  }

  function renderBrief() {
    const host = $('#briefGrid');
    host.innerHTML = '';
    const ranking = state.data.ranking || {};
    const kospi = ranking.KOSPI || {};
    const kosdaq = ranking.KOSDAQ || {};
    const top = (kospi.trading_value || [])[0] || (kosdaq.trading_value || [])[0];
    const gainers = [...(kospi.gainers || []), ...(kosdaq.gainers || [])]
      .filter((r) => (r.change_rate || 0) >= 4)
      .sort((a, b) => (b.change_rate || 0) - (a.change_rate || 0));
    const foreignTop = (kospi.foreign_net_buy || [])[0] || (kosdaq.foreign_net_buy || [])[0];
    const instTop = (kospi.institution_net_buy || [])[0] || (kosdaq.institution_net_buy || [])[0];
    const tracked = state.data.tracked || [];
    const flags = tracked
      .filter((r) => isNum(r.since_20h_pct))
      .sort((a, b) => Math.abs(b.since_20h_pct) - Math.abs(a.since_20h_pct))
      .slice(0, 3);

    const tomorrow = nextTradingEvents();

    host.append(
      el('div', { class: 'brief' },
        el('h4', {}, '오늘 거래대금 1위'),
        top ? el('div', { class: 'brief-main' }, top.name,
          el('span', { class: `badge ${cls(top.change_rate)}`, text: fmtPct(top.change_rate) })) : el('div', { class: 'brief-empty', text: '—' }),
        top ? el('div', { class: 'brief-row' }, el('span', {}, '거래대금'), el('b', {}, fmtMoney(top.value))) : null,
        top ? el('div', { class: 'brief-row' }, el('span', {}, 'NXT 20시 종가'), el('b', {}, fmtPrice(top.close_2000))) : null,
        top ? el('div', { class: 'brief-row' }, el('span', {}, '20시 대비'), el('b', { class: cls(top.since_20h_pct) }, fmtPct(top.since_20h_pct))) : null
      ),
      el('div', { class: 'brief' },
        el('h4', {}, '상승률 4% 이상'),
        el('div', { class: 'brief-main' }, `${nf(gainers.length)}종목`),
        gainers.slice(0, 3).map((r) => el('div', { class: 'brief-row' }, el('span', {}, r.name), el('b', { class: 'up' }, fmtPct(r.change_rate))))
      ),
      el('div', { class: 'brief' },
        el('h4', {}, '오늘의 수급 대장'),
        foreignTop ? el('div', { class: 'brief-row' }, el('span', {}, '외국인'), el('b', {}, foreignTop.name)) : null,
        instTop ? el('div', { class: 'brief-row' }, el('span', {}, '기관'), el('b', {}, instTop.name)) : null,
        top && isNum(top.since_20h_pct) ? el('div', { class: 'brief-row' }, el('span', {}, '1위 20시 대비'), el('b', { class: cls(top.since_20h_pct) }, fmtPct(top.since_20h_pct))) : null
      ),
      el('div', { class: 'brief' },
        el('h4', {}, tomorrow.label),
        tomorrow.items.length
          ? tomorrow.items.slice(0, 3).map((e) => el('div', { class: 'brief-row' },
              el('span', { text: e.time ? `${e.time} ${e.title}` : e.title }),
              el('b', { class: 'badge', text: e.category_label || '' })))
          : el('div', { class: 'brief-empty', text: '예정된 일정이 없습니다.' })
      )
    );
  }

  function nextTradingEvents() {
    const cal = state.data.calendar || {};
    const today = cal.today || todayISO();
    const KEY = ['economicIndicators', 'holiday', 'expiration'];
    const events = [
      ...((cal.month && cal.month.events) || []),
      ...((cal.week && cal.week.events) || []),
      ...(cal.upcoming_major || []),
    ];
    const upcoming = [];
    const seen = new Set();
    for (const e of events) {
      if (!e || !e.date || e.date <= today || !KEY.includes(e.category)) continue;
      const k = `${e.date}|${e.title}|${e.time}`;
      if (seen.has(k)) continue;
      seen.add(k);
      upcoming.push(e);
    }
    upcoming.sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
    if (!upcoming.length) return { label: '다음 주요 일정', items: [] };
    const firstDate = upcoming[0].date;
    const lab = dateLabel(firstDate);
    const isTomorrow = firstDate === addDays(today, 1);
    return {
      label: `${isTomorrow ? '내일' : lab.date} 주요 일정 (${lab.dow})`,
      items: upcoming.filter((e) => e.date === firstDate).slice(0, 4),
    };
  }

  function addDays(iso, n) {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  function kstTime(v) {
    if (!v) return '';
    const s = String(v);
    if (s.includes('T') || s.includes('-')) {
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) {
        return d.toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false });
      }
    }
    return asOfTime(s);
  }

  /* ---------------- 렌더: 주도섹터 ---------------- */
  function sortRows(rows, key) {
    const s = state.sort[key];
    if (!s) return rows;
    const dir = s.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = a[s.key];
      const bv = b[s.key];
      if (typeof av === 'string' || typeof bv === 'string') {
        return String(av || '').localeCompare(String(bv || '')) * dir;
      }
      return ((isNum(av) ? av : -Infinity) - (isNum(bv) ? bv : -Infinity)) * dir;
    });
  }

  function renderSector() {
    const market = state.sectorMarket;
    const payload = (state.data.ranking && state.data.ranking[market]) || {};
    const q = state.sectorQuery.trim();
    const marketName = market === 'KOSPI' ? '코스피' : '코스닥';

    const match = (r) => !q || (r.name || '').includes(q) || (r.code || '').includes(q);
    const valueRows = (payload.trading_value || [])
      .filter((r) => (!state.riseOnly || (r.change_rate || 0) >= 4) && match(r));

    $('#valueSub').textContent = '보통주 기준 · NXT 20시 종가 대비 포함';
    $('#valueCount').textContent = `${nf(valueRows.length)}종목`;
    renderDenseTable($('#valueTable'), 'value', sortRows(valueRows, 'value').slice(0, 20), 'value', {
      empty: state.riseOnly ? '상승률 4% 이상인 거래대금 상위 종목이 없습니다.' : '거래대금 데이터가 없습니다.',
    });

    const gainers = (payload.gainers || [])
      .filter((r) => (r.change_rate || 0) >= 4 && match(r));
    $('#gainersSub').textContent = `4% 이상 · ${marketName}`;
    $('#gainersCount').textContent = `${nf(gainers.length)}종목`;
    renderDenseTable($('#gainersTable'), 'gainers', sortRows(gainers, 'gainers').slice(0, 20), 'gainers', {
      empty: '상승률 4% 이상 종목이 없습니다.',
    });

    renderHeatmap();
    renderThemes();
    renderHistory();
  }

  function renderDenseTable(table, sortKey, rows, kind, opts = {}) {
    table.classList.add('dense');
    const columns = kind === 'gainers'
      ? [
          { key: 'change_rate', label: '등락률', num: true, render: (r) => span(cls(r.change_rate), fmtPct(r.change_rate)) },
          { key: 'price', label: '현재가', num: true, render: (r) => span('mono', fmtPrice(r.price)) },
          { key: 'value', label: '거래대금', num: true, render: (r) => span('', fmtMoney(r.value)) },
          { key: 'upper', label: '상한가', num: true, render: (r) => {
              if (!r.upper_limit_price) return span('', '—');
              if ((r.price || 0) >= r.upper_limit_price - 0.5) {
                return el('span', { class: 'badge upper', text: r.upper_at ? `상한 ${r.upper_at}` : '상한가' });
              }
              return span('', '—');
            } },
        ]
      : [
          { key: 'price', label: '현재가', num: true, render: (r) => span('mono', fmtPrice(r.price)) },
          { key: 'change_rate', label: '등락률', num: true, render: (r) => span(cls(r.change_rate), fmtPct(r.change_rate)) },
          { key: 'nxt', label: 'NXT', num: true, render: (r) => {
              const n = r.nxt || {};
              if (!n.price) return span('', '—');
              return el('span', { class: 'badge nxt', text: fmtPrice(n.price) });
            } },
          { key: 'since_20h_pct', label: '20시 대비', num: true, render: (r) => span(cls(r.since_20h_pct), fmtPct(r.since_20h_pct)) },
          { key: 'value', label: '거래대금', num: true, render: (r) => span('', fmtMoney(r.value)) },
          { key: 'market_cap', label: '시총', num: true, render: (r) => span('', fmtMoney(r.market_cap)) },
        ];

    table.innerHTML = '';
    const thead = el('thead', {}, el('tr', {},
      el('th', { text: '#' }),
      el('th', { text: '종목명' }),
      columns.map((col) => {
        const active = state.sort[sortKey] && state.sort[sortKey].key === col.key;
        const sortable = col.key !== 'upper';
        return el('th', {
          class: `num ${sortable ? 'sortable-col' : ''}`,
          onclick: sortable ? () => toggleSort(sortKey, col.key, renderSector) : null,
        }, col.label, active ? el('span', { class: 'sort-mark', text: state.sort[sortKey].dir === 'asc' ? '▲' : '▼' }) : null);
      })
    ));
    const tbody = el('tbody');
    if (!rows.length) {
      tbody.append(el('tr', { class: 'empty-row' }, el('td', { colspan: columns.length + 2, text: opts.empty || '데이터가 없습니다.' })));
    } else {
      rows.forEach((r, i) => {
        const tr = el('tr', { onclick: () => openDrawer(r.code) },
          el('td', { class: 'rank', text: String(i + 1) }),
          el('td', {},
            el('span', { class: 'name-cell' },
              el('span', { text: r.name || '—' }),
              r.market ? el('span', { class: 'mkt-tag', text: r.market === 'KOSPI' ? 'KP' : 'KD' }) : null
            )
          )
        );
        for (const col of columns) {
          const cell = col.render ? col.render(r) : span('', col.value || '');
          tr.append(el('td', { class: col.num ? 'num' : '' }, cell));
        }
        tbody.append(tr);
      });
    }
    table.append(thead, tbody);
  }

  function span(className, text) {
    return el('span', { class: className || null, text: text === undefined || text === null ? '—' : String(text) });
  }

  function toggleSort(sortKey, key, rerender) {
    const cur = state.sort[sortKey];
    if (cur && cur.key === key) {
      if (cur.dir === 'desc') state.sort[sortKey] = { key, dir: 'asc' };
      else delete state.sort[sortKey];
    } else {
      state.sort[sortKey] = { key, dir: 'desc' };
    }
    rerender();
  }

  function heatColor(rate) {
    const v = Math.min(1, Math.abs(rate || 0) / 8);
    if (rate > 0) return `rgba(255, 82, 99, ${0.08 + v * 0.42})`;
    if (rate < 0) return `rgba(61, 139, 255, ${0.08 + v * 0.42})`;
    return 'var(--panel-2)';
  }

  function renderHeatmap() {
    const host = $('#heatmap');
    host.innerHTML = '';
    const kind = state.heatKind;
    const items = ((state.data.sectors || {})[kind] || []).slice(0, 30);
    if (!items.length) {
      host.append(el('div', { class: 'data-error', text: '업종 데이터가 없습니다.' }));
      return;
    }
    const maxValue = Math.max(...items.map((x) => x.value || 0), 1);
    for (const it of items) {
      const cell = el('div', {
        class: 'heat-cell',
        style: `background:${heatColor(it.change_rate)}`,
        title: `${it.name} ${fmtPct(it.change_rate)} · 거래대금 ${fmtMoney(it.value)}`,
      },
        el('div', { class: 'heat-name', text: it.name }),
        el('div', { class: `heat-rate ${cls(it.change_rate)}`, text: fmtPct(it.change_rate) }),
        el('div', { class: 'heat-meta', text: `▲${nf(it.rising || 0)} ▼${nf(it.falling || 0)}` })
      );
      const scale = 0.72 + 0.9 * ((it.value || 0) / maxValue);
      cell.style.fontSize = `${Math.min(1.25, scale).toFixed(2)}em`;
      cell.addEventListener('click', () => {
        state.heatKind = kind;
        toast(`${it.name} · 거래대금 ${fmtMoney(it.value)}`);
      });
      host.append(cell);
    }
  }

  function renderThemes() {
    const host = $('#themeList');
    host.innerHTML = '';
    const sectors = state.data.sectors || {};
    const themes = (sectors.themes || []).slice(0, 12);
    const details = sectors.theme_details || {};
    const filterNote = $('#themeFilterNote');
    if (filterNote) {
      filterNote.textContent = sectors.filter
        ? `잡주 제외 기준: ${sectors.filter} · 대장주는 당일 등락률 1위(동률이면 거래대금)`
        : '';
    }
    if (!themes.length) {
      host.append(el('div', { class: 'data-error', text: '테마 데이터가 없습니다.' }));
      return;
    }
    for (const t of themes) {
      const c = cls(t.change_rate);
      const detail = details[String(t.code)];
      const item = el('div', { class: 'theme-item' });
      const btn = el('button', { class: 'theme-btn', type: 'button', 'aria-expanded': 'false' },
        el('span', { class: 't-rank', text: nf(t.rank || 0) }),
        el('span', { class: 't-name' },
          el('span', { text: t.name }),
          detail
            ? el('small', {},
                `유효 ${nf(detail.valid || 0)}종목`,
                detail.excluded ? ` · 잡주 ${nf(detail.excluded)}개 제외` : '')
            : null
        ),
        el('span', { class: `t-rate ${c}`, text: fmtPct(t.change_rate) }),
        el('span', { class: 't-toggle', text: detail ? '▾' : '' })
      );
      item.append(btn);

      // 대장주·2등주는 펼치지 않아도 바로 보인다.
      if (detail) {
        const picks = el('div', { class: 'theme-picks' },
          pickChip(detail.leader, 'leader') || el('span', { class: 'lt-empty', text: '유효 종목 없음' }),
          pickChip(detail.second, 'second')
        );
        item.append(picks);
      }

      if (detail) {
        const body = el('div', { class: 'theme-body' });
        if (detail.description) body.append(el('p', { class: 'theme-desc', text: detail.description }));
        const rest = (detail.stocks || []).slice(2);
        if (rest.length) {
          body.append(el('p', { class: 'theme-rank-note', text: '3위 이하 주요 종목' }));
          const stocks = el('div', { class: 'theme-stocks' });
          for (const s of rest) {
            stocks.append(el('div', { class: 'theme-stock', onclick: () => openDrawer(s.code) },
              el('span', { class: 'ts-name', text: `${s.rank}. ${s.name}` }),
              el('span', { class: cls(s.change_rate), text: fmtPct(s.change_rate) })
            ));
          }
          body.append(stocks);
        }
        if (detail.excluded_reasons && Object.keys(detail.excluded_reasons).length) {
          const reasons = Object.entries(detail.excluded_reasons)
            .map(([k, v]) => `${k} ${nf(v)}`).join(' · ');
          body.append(el('p', { class: 'theme-excluded', text: `제외: ${reasons}` }));
        }
        item.append(body);
        btn.addEventListener('click', () => {
          const open = item.classList.toggle('is-open');
          btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
      } else {
        btn.disabled = true;
        btn.style.cursor = 'default';
      }
      host.append(item);
    }
  }

  function renderHistory() {
    const host = $('#sectorHistory');
    host.innerHTML = '';
    const history = [...(((state.data.sectors || {}).history) || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    if (!history.length) {
      host.append(el('div', { class: 'data-error', text: '아직 쌓인 기록이 없습니다. 거래일마다 자동으로 쌓입니다.' }));
      return;
    }
    $('#historySub').textContent = `최근 ${history.length}거래일 · 1위 업종·테마`;
    for (const h of history.slice(0, 10)) {
      const tags = el('div', { class: 'history-tags' });
      for (const ind of (h.industries || []).slice(0, 3)) {
        tags.append(el('span', { class: 'history-tag' }, ind.name, el('b', { class: cls(ind.change_rate), text: fmtPct(ind.change_rate) })));
      }
      for (const th of (h.themes || []).slice(0, 2)) {
        tags.append(el('span', { class: 'history-tag' }, el('span', { style: 'color:var(--text-3);margin-right:4px', text: '테마' }), th.name,
          el('b', { class: cls(th.change_rate), text: fmtPct(th.change_rate) })));
      }
      host.append(el('div', { class: 'history-row' },
        el('span', { class: 'history-date', text: shortDate(h.date) }),
        tags
      ));
    }
  }

  /* ---------------- 렌더: 증시 일정 ---------------- */
  const CAT_LABELS = {
    economicIndicators: '경제지표',
    holiday: '휴장일',
    expiration: '선물·옵션 만기',
    earnings: '실적',
    dividends: '배당',
    ipo: '공모주',
  };

  function renderCalendar() {
    const cal = state.data.calendar || {};
    const range = cal[state.calRange] || { events: [] };
    const today = cal.today || todayISO();
    if (!state.calSelected) state.calSelected = today;

    renderCalChips();

    const grid = $('#calGrid');
    const head = $('#calGridHead');
    grid.innerHTML = '';
    head.innerHTML = '';
    for (const dow of ['일', '월', '화', '수', '목', '금', '토']) {
      head.append(el('div', { class: dow === '일' ? 'sun' : dow === '토' ? 'sat' : '', text: dow }));
    }

    let days = [];
    if (state.calRange === 'month') {
      const start = new Date(`${range.from || today}T00:00:00Z`);
      const end = new Date(`${range.to || today}T00:00:00Z`);
      const cursor = new Date(start);
      cursor.setUTCDate(cursor.getUTCDate() - cursor.getUTCDay());
      while (cursor <= end) {
        days.push(new Date(cursor));
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    } else {
      const start = new Date(`${range.from || today}T00:00:00Z`);
      for (let i = 0; i < 7; i++) {
        const d = new Date(start);
        d.setUTCDate(d.getUTCDate() + i);
        days.push(d);
      }
    }

    const byDate = new Map();
    for (const e of (state.data.calendar.month && state.data.calendar.month.events) || []) {
      if (!byDate.has(e.date)) byDate.set(e.date, []);
      byDate.get(e.date).push(e);
    }
    for (const e of (state.data.calendar.week && state.data.calendar.week.events) || []) {
      if (!byDate.has(e.date)) byDate.set(e.date, []);
      if (!byDate.get(e.date).includes(e)) byDate.get(e.date).push(e);
    }

    for (const d of days) {
      const iso = d.toISOString().slice(0, 10);
      const dow = d.getUTCDay();
      const list = (byDate.get(iso) || []).filter((e) => state.calCats.has(e.category));
      const cell = el('div', {
        class: `cal-day-cell ${dow === 0 ? 'sun' : dow === 6 ? 'sat' : ''} ` +
               `${iso === today ? 'is-today' : ''} ${iso === state.calSelected ? 'is-selected' : ''}` +
               `${(iso < range.from || iso > range.to) ? ' is-out' : ''}`,
        onclick: () => { state.calSelected = iso; renderCalendar(); },
      },
        el('div', { class: 'cal-day-num' },
          el('span', { text: String(d.getUTCDate()) }),
          list.length ? el('span', { style: 'font-size:9px;color:var(--text-3)', text: String(list.length) }) : null
        ),
        el('div', { class: 'cal-dots' },
          list.slice(0, 4).map((e) => el('i', { class: 'cal-dot', style: `background:${CAL_COLORS[e.category] || 'var(--text-3)'}` }))
        ),
        list.length ? el('div', { class: 'cal-mini', text: list[0].title }) : null
      );
      grid.append(cell);
    }

    renderCalLegend();
    renderCalendarDay();
    renderUpcoming();
  }

  function renderCalChips() {
    const host = $('#calChips');
    host.innerHTML = '';
    const counts = (state.data.calendar || {}).counts || {};
    const events = ((state.data.calendar || {}).month || {}).events || [];
    const monthCounts = {};
    for (const e of events) monthCounts[e.category] = (monthCounts[e.category] || 0) + 1;
    const keyActive = ['economicIndicators', 'holiday', 'expiration', 'earnings'].every((c) => state.calCats.has(c));
    host.append(el('button', {
      class: `chip ${keyActive ? 'is-active' : ''}`, type: 'button',
      onclick: () => {
        if (keyActive) state.calCats.clear();
        else state.calCats = new Set(['economicIndicators', 'holiday', 'expiration', 'earnings']);
        renderCalendar();
      },
    }, '주요 일정'));
    for (const [key, label] of Object.entries(CAT_LABELS)) {
      const active = state.calCats.has(key);
      host.append(el('button', {
        class: `chip ${active ? 'is-active' : ''}`, type: 'button',
        onclick: () => {
          if (state.calCats.has(key)) state.calCats.delete(key); else state.calCats.add(key);
          renderCalendar();
        },
      },
        el('i', { class: 'swatch', style: `background:${CAL_COLORS[key]}` }),
        label,
        el('span', { class: 'cnt', text: nf(monthCounts[key] || counts[key] || 0) })
      ));
    }
  }

  function renderCalLegend() {
    const host = $('#calLegend');
    host.innerHTML = '';
    for (const [key, label] of Object.entries(CAT_LABELS)) {
      host.append(el('span', {}, el('i', { style: `background:${CAL_COLORS[key]}` }), label));
    }
    const range = (state.data.calendar || {}).fetched_range;
    if (range) {
      host.append(el('span', { class: 'cal-note', text: `수집 범위 ${shortDate(range.from)} ~ ${shortDate(range.to)} · 지난 일정은 범위 밖이면 비어 있습니다.` }));
    }
  }

  function renderCalendarDay() {
    const host = $('#calendarList');
    host.innerHTML = '';
    const iso = state.calSelected;
    if (!iso) return;
    const lab = dateLabel(iso);
    $('#calDayTitle').textContent = `${lab.full} (${lab.dow})`;
    const all = [...(((state.data.calendar || {}).month || {}).events || []),
                 ...(((state.data.calendar || {}).week || {}).events || [])];
    const seen = new Set();
    const list = all.filter((e) => {
      if (e.date !== iso || !state.calCats.has(e.category)) return false;
      const k = `${e.date}|${e.title}|${e.time}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    $('#calDaySub').textContent = list.length ? `${list.length}건` : '선택한 조건의 일정이 없습니다';
    if (!list.length) {
      host.append(el('li', { class: 'empty-note', text: '이 날짜에는 표시할 일정이 없습니다. 위 필터를 조정해 보세요.' }));
      return;
    }
    for (const e of list) host.append(calendarRow(e));
  }

  function renderUpcoming() {
    const host = $('#upcomingList');
    host.innerHTML = '';
    const cal = state.data.calendar || {};
    const today = cal.today || todayISO();
    const list = (cal.upcoming_major || []).filter((e) => e.date >= today).slice(0, 6);
    if (!list.length) {
      host.append(el('li', { class: 'empty-note', text: '예정된 주요 일정이 없습니다.' }));
      return;
    }
    for (const e of list) host.append(calendarRow(e, true));
  }

  function calendarRow(e, showDate = false) {
    const imp = e.importance === 'very_high' ? '★★★' : e.importance === 'high' ? '★★' : e.importance === 'medium' ? '★' : '';
    return el('li', { class: 'cal-event' },
      el('span', { class: 'cal-time', text: showDate ? `${shortDate(e.date)}${e.time ? ` ${e.time}` : ''}` : (e.time || '—') }),
      el('div', {},
        el('div', { class: 'cal-title' },
          e.nation ? el('span', { class: `flag ${e.nation}`, text: e.nation_label || e.nation }) : null,
          el('span', { text: e.title || '—' })
        ),
        e.subtitle ? el('div', { class: 'cal-sub', text: e.subtitle }) : null,
        (e.information || []).length
          ? el('div', { class: 'cal-values' },
              e.information.map((i) => el('span', { class: 'cal-val', text: `${i.label} ${i.value ?? '—'}${i.badge ? ` (${i.badge})` : ''}` })))
          : null
      ),
      el('span', { class: 'cal-imp', text: imp })
    );
  }

  /* ---------------- 렌더: 공시 ---------------- */
  function renderDisclosure() {
    const disc = state.data.disclosures || {};
    const items = disc.items || [];
    $('#discNote').textContent = items.length ? `최근 ${items.length}건 · ${(disc.as_of || '').slice(11, 16)} 갱신` : '';
    const chips = $('#discChips');
    chips.innerHTML = '';
    const counts = disc.counts || {};
    chips.append(el('button', { class: `chip ${state.discCat === 'all' ? 'is-active' : ''}`, type: 'button', onclick: () => { state.discCat = 'all'; renderDisclosure(); } },
      '전체', el('span', { class: 'cnt', text: nf(disc.total || items.length) })));
    for (const [cat, cnt] of Object.entries(counts)) {
      chips.append(el('button', { class: `chip ${state.discCat === cat ? 'is-active' : ''}`, type: 'button', onclick: () => { state.discCat = cat; renderDisclosure(); } },
        cat, el('span', { class: 'cnt', text: nf(cnt) })));
    }

    const host = $('#discList');
    host.innerHTML = '';
    const list = items.filter((it) => state.discCat === 'all' || it.category === state.discCat);
    if (!list.length) {
      host.append(el('li', { class: 'empty-note', text: '해당하는 공시가 없습니다.' }));
      return;
    }
    for (const it of list) {
      const corp = el('span', { class: 'disc-corp' },
        el('span', { text: it.corp_name || '—' }),
        it.market ? el('span', { class: 'mkt-tag', text: it.market.replace('시장', '') }) : null,
        it.high ? el('span', { class: 'badge gold', text: '주요' }) : null
      );
      host.append(el('li', { class: 'disc-item' },
        el('span', { class: 'disc-time', text: it.time || '—' }),
        el('div', { class: 'disc-main' },
          corp,
          el('div', { class: 'disc-title' },
            el('a', { href: it.url, target: '_blank', rel: 'noopener noreferrer', text: it.title || '' })
          )
        ),
        el('div', { class: 'disc-meta' },
          el('span', { class: 'badge', text: it.category || '기타' })
        )
      ));
    }
  }

  /* ---------------- 드로어 ---------------- */
  function findStock(code) {
    if (!code) return null;
    const tracked = (state.data.tracked || []).find((r) => r.code === code);
    if (tracked) return { ...tracked, _rich: true };
    for (const market of ['KOSPI', 'KOSDAQ']) {
      const payload = (state.data.ranking || {})[market] || {};
      for (const key of ['trading_value', 'gainers', 'foreign_net_buy', 'institution_net_buy']) {
        const hit = (payload[key] || []).find((r) => r.code === code);
        if (hit) return hit;
      }
    }
    for (const det of Object.values((state.data.sectors || {}).theme_details || {})) {
      const hit = (det.stocks || []).find((r) => r.code === code);
      if (hit) return hit;
    }
    const lead = ((state.data.leaders || {}).stocks || []).find((r) => r.code === code);
    if (lead) return lead;
    const u = (state.data.universe || []).find((r) => r.code === code);
    if (u) return u;
    return null;
  }

  function openDrawer(code) {
    const s = findStock(code);
    if (!s) return;
    state.openCode = code;
    $('#drawerCode').textContent = `${s.code} · ${s.market || '—'}`;
    $('#drawerName').textContent = s.name || '—';
    const body = $('#drawerBody');
    body.innerHTML = '';
    const c = cls(s.change_rate);
    body.append(
      el('div', { class: 'drawer-price-row' },
        el('span', { class: 'drawer-price', text: fmtPrice(s.price) }),
        el('span', { class: `drawer-chg ${c}`, text: `${fmtChange(s.change)} (${fmtPct(s.change_rate)})` })
      )
    );
    if (s.spark && s.spark.length > 1) {
      const sp = sparkline(s.spark, { width: 380, height: 64, color: c === 'up' ? 'var(--up)' : 'var(--down)' });
      sp.classList.add('drawer-spark');
      body.append(sp);
    }
    const cells = [
      ['거래대금', fmtMoney(s.value)],
      ['시가총액', fmtMoney(s.market_cap)],
      ['거래량', fmtVolume(s.volume)],
      ['외국인 보유율', isNum(s.foreign_hold_rate) ? `${nf(s.foreign_hold_rate, 2)}%` : '—'],
      ['PER', isNum(s.per) ? nf(s.per, 2) : '—'],
      ['PBR', isNum(s.pbr) ? nf(s.pbr, 2) : '—'],
      ['52주 고가', fmtPrice(s.high52)],
      ['52주 저가', fmtPrice(s.low52)],
    ];
    if (s.nxt) {
      cells.push(['NXT 현재가', fmtPrice(s.nxt.price)]);
      cells.push(['NXT 거래대금', fmtMoney(s.nxt.value)]);
    }
    if (s.close_2000) {
      cells.push([`${shortDate(s.ref_date)} 20:00 종가`, fmtPrice(s.close_2000)]);
      cells.push(['20시 대비', fmtPct(s.since_20h_pct)]);
    }
    const grid = el('div', { class: 'drawer-grid' });
    for (const [k, v] of cells) {
      grid.append(el('div', { class: 'drawer-cell' }, el('span', { text: k }), el('b', { text: v })));
    }
    body.append(grid);
    body.append(el('div', { class: 'drawer-actions' },
      el('a', { class: 'btn primary', href: `https://finance.naver.com/item/main.naver?code=${s.code}`, target: '_blank', rel: 'noopener noreferrer', text: '네이버 증권에서 보기' }),
      el('a', { class: 'btn', href: `https://finance.naver.com/item/coinfo.naver?code=${s.code}`, target: '_blank', rel: 'noopener noreferrer', text: '기업정보' })
    ));
    body.append(el('p', { class: 'drawer-note', text: '수치는 수집 시점의 공개 데이터입니다. 투자 판단 전 증권사 HTS/MTS에서 다시 확인하세요.' }));

    $('#drawerOverlay').hidden = false;
    requestAnimationFrame(() => {
      $('#drawerOverlay').classList.add('is-show');
      $('#drawer').classList.add('is-open');
      $('#drawer').setAttribute('aria-hidden', 'false');
    });
    hideSearch();
  }

  function closeDrawer() {
    $('#drawerOverlay').classList.remove('is-show');
    $('#drawer').classList.remove('is-open');
    $('#drawer').setAttribute('aria-hidden', 'true');
    state.openCode = null;
    setTimeout(() => { $('#drawerOverlay').hidden = true; }, 220);
  }

  /* ---------------- 검색 ---------------- */
  let searchItems = [];

  function buildSearch() {
    const q = ($('#searchInput').value || '').trim().toLowerCase();
    const box = $('#searchResults');
    if (!q) { hideSearch(); return; }
    const universe = state.data.universe || [];
    const scored = [];
    for (const s of universe) {
      const name = (s.name || '').toLowerCase();
      const code = s.code || '';
      let score = -1;
      if (code === q) score = 100;
      else if (name === q) score = 90;
      else if (name.startsWith(q)) score = 70;
      else if (name.includes(q)) score = 50;
      else if (code.startsWith(q)) score = 40;
      if (score > 0) scored.push({ s, score });
    }
    scored.sort((a, b) => b.score - a.score || (b.s.value || 0) - (a.s.value || 0));
    searchItems = scored.slice(0, 8).map((x) => x.s);
    state.searchIndex = searchItems.length ? 0 : -1;

    box.innerHTML = '';
    if (!searchItems.length) {
      box.append(el('div', { class: 'search-empty', text: '화면에 담긴 종목에서 찾지 못했어요. 네이버 증권에서 검색해 보세요.' }));
    } else {
      searchItems.forEach((s, i) => {
        box.append(el('div', {
          class: `search-item ${i === 0 ? 'is-active' : ''}`,
          role: 'option',
          onclick: () => { openDrawer(s.code); $('#searchInput').value = ''; },
          onmouseenter: () => setSearchActive(i),
        },
          el('span', { class: 's-name', text: s.name }),
          el('span', { class: 's-code', text: s.code }),
          el('span', { class: `s-price ${cls(s.change_rate)}`, text: `${fmtPrice(s.price)} ${fmtPct(s.change_rate)}` })
        ));
      });
    }
    box.hidden = false;
    $('#searchInput').setAttribute('aria-expanded', 'true');
  }

  function setSearchActive(i) {
    state.searchIndex = i;
    $$('#searchResults .search-item').forEach((n, idx) => n.classList.toggle('is-active', idx === i));
  }

  function hideSearch() {
    const box = $('#searchResults');
    box.hidden = true;
    $('#searchInput').setAttribute('aria-expanded', 'false');
    searchItems = [];
    state.searchIndex = -1;
  }

  /* ---------------- 이벤트 ---------------- */
  function bindTabs() {
    const tabs = $$('.tab');
    const ink = $('#tabInk');
    const moveInk = (tab) => {
      if (!tab || !ink) return;
      ink.style.width = `${tab.offsetWidth - 20}px`;
      ink.style.transform = `translateX(${tab.offsetLeft + 10}px)`;
    };
    tabs.forEach((tab) => {
      tab.addEventListener('click', (ev) => {
        ev.preventDefault();
        const target = document.getElementById(tab.dataset.target);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        tabs.forEach((t) => t.classList.toggle('is-active', t === tab));
        moveInk(tab);
      });
    });
    const setActive = (id) => {
      let activeTab = null;
      tabs.forEach((t) => {
        const on = t.dataset.target === id;
        t.classList.toggle('is-active', on);
        if (on) activeTab = t;
      });
      if (activeTab) moveInk(activeTab);
    };
    let ticking = false;
    const sync = () => {
      ticking = false;
      const line = window.scrollY + 160;
      let current = 'flow';
      for (const s of $$('.section')) {
        if (s.offsetTop <= line) current = s.id;
      }
      setActive(current);
    };
    window.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(sync);
    }, { passive: true });
    window.addEventListener('resize', () => { sync(); });
    setTimeout(() => moveInk($('.tab.is-active')), 60);
    sync();
  }

  function bindControls() {
    $('#flowMarketSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      state.flowMarket = btn.dataset.market;
      $$('#flowMarketSeg .seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderFlow();
    });

    $('#sectorMarketSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      state.sectorMarket = btn.dataset.market;
      $$('#sectorMarketSeg .seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderSector();
    });

    $('#riseFilter').addEventListener('change', (ev) => {
      state.riseOnly = ev.target.checked;
      renderSector();
    });

    let qTimer = null;
    $('#sectorSearch').addEventListener('input', (ev) => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => { state.sectorQuery = ev.target.value; renderSector(); }, 120);
    });

    $('#heatSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      state.heatKind = btn.dataset.kind;
      $$('#heatSeg .seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderHeatmap();
    });

    $('#overnightSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      state.overnightSort = btn.dataset.sort;
      $$('#overnightSeg .seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderOvernight();
    });

    $('#calRangeSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      state.calRange = btn.dataset.range;
      $$('#calRangeSeg .seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderCalendar();
    });

    $('#themeBtn').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });

    $('#refreshBtn').addEventListener('click', async () => {
      const btn = $('#refreshBtn');
      btn.classList.add('spin');
      try {
        state.data = await loadData(true);
        renderAll();
        toast('최신 데이터로 새로고침했어요');
      } catch (err) {
        toast('새로고침 실패 — 잠시 후 다시 시도해 주세요');
      } finally {
        setTimeout(() => btn.classList.remove('spin'), 500);
      }
    });

    // 검색
    const input = $('#searchInput');
    input.addEventListener('input', buildSearch);
    input.addEventListener('focus', () => { if (input.value.trim()) buildSearch(); });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (searchItems.length) setSearchActive((state.searchIndex + 1) % searchItems.length);
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (searchItems.length) setSearchActive((state.searchIndex - 1 + searchItems.length) % searchItems.length);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        const pick = searchItems[state.searchIndex] || searchItems[0];
        if (pick) { openDrawer(pick.code); input.value = ''; }
      } else if (ev.key === 'Escape') {
        hideSearch();
        input.blur();
      }
    });
    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('#searchWrap')) hideSearch();
    });
    document.addEventListener('keydown', (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        input.focus();
        input.select();
      }
      if (ev.key === 'Escape' && $('#drawer').classList.contains('is-open')) closeDrawer();
    });

    $('#drawerClose').addEventListener('click', closeDrawer);
    $('#drawerOverlay').addEventListener('click', closeDrawer);

    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!state.data) return;
        try { renderFlow(); } catch (e) { /* noop */ }
      }, 220);
    });
  }

  /* ---------------- 시작 ---------------- */
  function renderAll() {
    const sections = [renderMeta, renderFlow, renderMarket, renderSector, renderTodayBlocks,
                      renderCalendar, renderDisclosure];
    for (const fn of sections) {
      try {
        fn();
      } catch (err) {
        console.error('[stock-radar]', fn.name, err);
        toast(`${fn.name} 렌더링 중 오류가 났어요`);
      }
    }
  }

  async function init() {
    initTheme();
    bindTabs();
    bindControls();

    try {
      state.data = await loadData();
      renderAll();
    } catch (err) {
      $('#app').innerHTML = '';
      $('#app').append(
        el('div', { class: 'data-error' },
          el('p', { text: '데이터를 불러오지 못했어요.' }),
          el('p', {}, 'data/market.json 파일이 있는지 확인하거나, 아래 명령으로 다시 수집해 주세요.'),
          el('p', {}, el('code', { text: 'python3 scripts/fetch_market_data.py' })),
          el('p', { class: 'hint', text: `오류: ${err.message}` })
        )
      );
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
