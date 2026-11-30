/* =========================================================
   주식 레이더 — 대시보드 스크립트
   data/market.json 을 읽어 화면을 그린다. (의존성 없음)
   ========================================================= */
(() => {
  'use strict';

  const DATA_URL = 'data/market.json';
  const THEME_KEY = 'stock-radar-theme';

  const state = {
    data: null,
    flowMarket: 'KOSPI',
    sectorMarket: 'KOSPI',
    riseOnly: false,
    calRange: 'week',
    calCats: new Set(['economicIndicators', 'holiday', 'expiration']),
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

  const nf = (n, digits = 0) =>
    Number(n).toLocaleString('ko-KR', { maximumFractionDigits: digits, minimumFractionDigits: digits });

  function fmtPrice(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1000) return nf(Math.round(n));
    return nf(n, abs < 10 ? 2 : 1);
  }

  function fmtIndex(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    return nf(n, Math.abs(n) >= 1000 ? 2 : 2);
  }

  function fmtPct(n, withSign = true) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const sign = withSign && n > 0 ? '+' : '';
    return `${sign}${nf(n, 2)}%`;
  }

  function fmtChange(n, decimals = null) {
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    const sign = n > 0 ? '+' : n < 0 ? '−' : '';
    const d = decimals !== null ? decimals : Math.abs(n) >= 100 ? 0 : 2;
    return `${sign}${nf(Math.abs(n), d)}`;
  }

  function fmtMoney(won) {
    if (won === null || won === undefined || Number.isNaN(won)) return '—';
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
    if (n === null || n === undefined || Number.isNaN(n)) return '—';
    if (n >= 1e8) return `${nf(n / 1e8, 2)}억주`;
    if (n >= 1e4) return `${nf(n / 1e4, 1)}만주`;
    return `${nf(n)}주`;
  }

  const dirClass = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : 'flat');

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

  function dateLabel(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = ['일', '월', '화', '수', '목', '금', '토'][dt.getUTCDay()];
    return { date: `${m}월 ${d}일`, dow, full: `${y}.${m}.${d}` };
  }

  function shortDate(iso) {
    const [, m, d] = iso.split('-').map(Number);
    return `${m}/${d}`;
  }

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('is-show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('is-show'), 2200);
  }

  /* ---------------- 테마(라이트/다크) ---------------- */
  function applyTheme(theme, persist = true) {
    document.documentElement.setAttribute('data-theme', theme);
    $('#themeBtn').textContent = theme === 'dark' ? '🌙' : '☀️';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0a0e13' : '#f2f5f9');
    if (persist) localStorage.setItem(THEME_KEY, theme);
  }

  function initTheme() {
    // 다크 모드가 기본. 사용자가 바꾼 경우에만 그 설정을 따른다.
    const saved = localStorage.getItem(THEME_KEY);
    applyTheme(saved === 'light' ? 'light' : 'dark', false);
  }

  /* ---------------- 데이터 로드 ---------------- */
  async function loadData(bust = false) {
    const url = bust ? `${DATA_URL}?t=${Date.now()}` : DATA_URL;
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  /* ---------------- 렌더: 메타 ---------------- */
  function renderMeta() {
    const meta = state.data.meta || {};
    const genText = (meta.generated_at || '').slice(11, 16);
    const timeText = genText || '—';
    const td = meta.trading_date;
    const label = td ? dateLabel(td) : null;
    $('#updateText').innerHTML = '';
    $('#updateText').append(
      el('b', { text: '기준일' }), ' ',
      `${label ? `${label.full} (${label.dow})` : '—'} · `,
      el('b', { text: '갱신' }), ` ${timeText} KST · `,
      '네이버 증권 공개 데이터'
    );

    const pill = $('#marketStatusPill');
    const kospiStatus = meta.market_status && meta.market_status.kospi;
    pill.textContent = marketStatusLabel(kospiStatus);
    pill.className = `status-pill ${String(kospiStatus).toUpperCase() === 'OPEN' ? 'is-open' : 'is-closed'}`;

    const notes = [];
    if (meta.disclaimer) notes.push(meta.disclaimer);
    $('#footNote').textContent = notes.join(' ');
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
        const cls = dirClass(row.net);
        cards.append(
          el('div', { class: `inv-card ${cls}` },
            el('div', { class: 'inv-label' }, `${it.icon} ${it.label} 순매수`),
            el('div', { class: `inv-value ${cls}`, text: fmtMoney(row.net) }),
            el('div', { class: 'inv-sub' },
              el('span', { text: `매수 ${fmtMoney(row.buy)}` }),
              el('span', { text: `매도 ${fmtMoney(row.sell)}` })
            )
          )
        );
      }
    }

    renderTrendChart(payload && payload.history, latest && latest.date);
    renderBreakdown(latest);
    renderNetBuyTables();
  }

  function renderTrendChart(history, latestDate) {
    const host = $('#trendChart');
    host.innerHTML = '';
    if (!history || history.length === 0) {
      host.append(el('div', { class: 'data-error', text: '추이 데이터가 없습니다.' }));
      return;
    }
    const rows = history.slice(-10);
    const series = [
      { key: 'foreign', color: '#4cd1a0' },
      { key: 'institution', color: '#7a8cff' },
      { key: 'individual', color: '#ffb454' },
    ];
    let maxAbs = 1;
    for (const r of rows) {
      for (const s of series) {
        const v = Math.abs(r[s.key] || 0);
        if (v > maxAbs) maxAbs = v;
      }
    }
    const W = 620;
    const H = 210;
    const padL = 6;
    const padR = 6;
    const top = 10;
    const bottom = 30;
    const midY = (top + (H - bottom)) / 2;
    const half = (H - bottom - top) / 2 - 4;
    const slot = (W - padL - padR) / rows.length;
    const barW = Math.max(5, Math.min(12, (slot - 12) / 3));

    const parts = [];
    parts.push(`<line x1="${padL}" y1="${midY}" x2="${W - padR}" y2="${midY}" stroke="currentColor" stroke-opacity="0.18" stroke-width="1"/>`);

    rows.forEach((r, i) => {
      const cx = padL + slot * i + slot / 2;
      series.forEach((s, si) => {
        const v = r[s.key] || 0;
        const h = Math.max(1.5, (Math.abs(v) / maxAbs) * half);
        const x = cx - (barW * 3 + 4) / 2 + si * (barW + 2);
        const y = v >= 0 ? midY - h : midY;
        const vEok = Math.round(v / 1e8);
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(3, barW / 2)}" fill="${s.color}" fill-opacity="${r.date === latestDate ? '0.95' : '0.6'}">` +
          `<title>${r.date} ${s.key === 'foreign' ? '외국인' : s.key === 'institution' ? '기관' : '개인'} ${vEok.toLocaleString('ko-KR')}억</title></rect>`
        );
      });
      if (i % 2 === 0 || rows.length <= 6) {
        const [, mm, dd] = r.date.split('-');
        parts.push(`<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="10" fill="currentColor" fill-opacity="0.55">${Number(mm)}/${Number(dd)}</text>`);
      }
    });

    const svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 순매수 추이 막대 그래프" style="color: var(--text)">${parts.join('')}</svg>`;
    host.innerHTML = svg;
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
      const cls = dirClass(net);
      const w = Math.max(2, (Math.abs(net) / maxAbs) * 48);
      const bar = el('span', { class: cls });
      bar.style.width = `${w}%`;
      if (net >= 0) {
        bar.style.left = '50%';
      } else {
        bar.style.left = `${50 - w}%`;
      }
      host.append(
        el('li', {},
          el('span', { class: 'bd-label', text: d.label }),
          el('span', { class: 'bd-bar' }, bar),
          el('span', { class: `bd-val ${cls}`, text: fmtMoney(net) })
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
      const msg = el('tr', { class: 'empty-row' }, el('td', { colspan: 5, text: '선물 시장은 종목별 순매수 순위를 제공하지 않아요. 투자자별 금액은 위 카드에서 확인하세요.' }));
      ['#foreignTable', '#instTable'].forEach((sel) => {
        const t = $(sel);
        t.innerHTML = '';
        t.append(el('tbody', {}, msg.cloneNode(true)));
      });
      return;
    }

    buildStockTable($('#foreignTable'), payload.foreign_net_buy, {
      empty: '외국인 순매수 상위 데이터가 없습니다.',
      cols: ['현재가', '등락률', '거래대금'],
    });
    buildStockTable($('#instTable'), payload.institution_net_buy, {
      empty: '기관 순매수 상위 데이터가 없습니다.',
      cols: ['현재가', '등락률', '거래대금'],
    });
  }

  /**
   * 공통 종목 표 빌더
   * cols: ['현재가','등락률','거래대금','거래량','시가총액']
   */
  function buildStockTable(table, rows, opts = {}) {
    const cols = opts.cols || ['현재가', '등락률', '거래대금'];
    table.innerHTML = '';
    const thead = el('thead', {}, el('tr', {},
      el('th', { text: '#' }),
      el('th', { text: '종목명' }),
      cols.map((c) => el('th', { text: c }))
    ));
    const tbody = el('tbody');

    if (!rows || rows.length === 0) {
      tbody.append(el('tr', { class: 'empty-row' }, el('td', { colspan: cols.length + 2, text: opts.empty || '데이터가 없습니다.' })));
    } else {
      rows.forEach((r, i) => {
        const cls = dirClass(r.change_rate);
        const tr = el('tr', {},
          el('td', { text: String(i + 1) }),
          el('td', {},
            el('span', { class: 'name-cell' },
              el('span', { text: r.name || '—' }),
              r.market ? el('span', { class: 'mkt-tag', text: r.market === 'KOSPI' ? 'KP' : 'KD' }) : null
            )
          )
        );
        for (const c of cols) {
          if (c === '현재가') tr.append(el('td', { text: fmtPrice(r.price) }));
          else if (c === '등락률') tr.append(el('td', { class: cls, text: fmtPct(r.change_rate) }));
          else if (c === '거래대금') tr.append(el('td', { text: fmtMoney(r.value) }));
          else if (c === '거래량') tr.append(el('td', { text: fmtVolume(r.volume) }));
          else if (c === '시가총액') tr.append(el('td', { text: fmtMoney(r.market_cap) }));
        }
        tbody.append(tr);
      });
    }
    table.append(thead, tbody);
  }

  /* ---------------- 렌더: 시장종합 ---------------- */
  function quoteCard(item, opts = {}) {
    if (!item) {
      return el('div', { class: 'quote' },
        el('div', { class: 'quote-name', text: opts.name || '—' }),
        el('div', { class: 'quote-price', text: '—' }),
        el('div', { class: 'quote-delta flat', text: '데이터 없음' })
      );
    }
    const cls = dirClass(item.change_rate);
    return el('div', { class: `quote ${item.market_status === 'OPEN' ? 'is-live' : ''}` },
      el('div', { class: 'quote-name' },
        el('span', { text: opts.name || item.name || '—' }),
        opts.badge ? el('span', { class: 'mkt', text: opts.badge }) : null
      ),
      el('div', { class: 'quote-price', text: opts.index ? fmtIndex(item.price) : fmtPrice(item.price) }),
      el('div', { class: `quote-delta ${cls}`, text: `${fmtChange(item.change, opts.index ? 2 : null)} (${fmtPct(item.change_rate)})` }),
      el('div', { class: 'quote-foot' },
        el('span', { text: marketStatusLabel(item.market_status) }),
        el('span', { text: opts.foot || (item.as_of ? item.as_of.slice(11, 16) : '') })
      )
    );
  }

  function renderMarket() {
    const m = state.data.market || {};
    const grid = $('#quoteGrid');
    grid.innerHTML = '';

    grid.append(el('div', { class: 'quote-group-title', text: '국내 · 환율' }));
    grid.append(
      quoteCard(m.kospi, { name: '코스피', index: true }),
      quoteCard(m.kosdaq, { name: '코스닥', index: true }),
      quoteCard(m.kospi200_futures, { name: '코스피200 선물', badge: 'FUT', index: true }),
      quoteCard(m.fx_usd_krw, { name: '원/달러', index: true }),
      quoteCard(m.dxy, { name: '달러인덱스', index: true }),
      quoteCard(m.vix, { name: 'VIX', index: true })
    );

    grid.append(el('div', { class: 'quote-group-title', text: '미국 야간 · 선물' }));
    grid.append(
      quoteCard((m.us_futures || {}).nasdaq100, { name: '나스닥100 선물', index: true, badge: 'NQ' }),
      quoteCard((m.us_futures || {}).sp500, { name: 'S&P500 선물', index: true, badge: 'ES' })
    );

    grid.append(el('div', { class: 'quote-group-title', text: '미국 지수 (전일 종가)' }));
    grid.append(
      quoteCard((m.us || {}).nasdaq, { name: '나스닥 종합', index: true }),
      quoteCard((m.us || {}).sp500, { name: 'S&P 500', index: true }),
      quoteCard((m.us || {}).dow, { name: '다우존스', index: true })
    );

    const kospiExtra = (m.kospi && m.kospi.extra) || {};
    if (kospiExtra.risingCount !== undefined) {
      $('#marketNote').textContent =
        `코스피 상승 ${nf(kospiExtra.risingCount)} · 하락 ${nf(kospiExtra.fallingCount)} 종목`;
    }

    const leaders = $('#leaders');
    leaders.innerHTML = '';
    const list = m.leaders || [];
    if (!list.length) {
      leaders.append(el('div', { class: 'data-error', text: '대표 종목 데이터를 불러오지 못했어요.' }));
    }
    for (const s of list) {
      const cls = dirClass(s.change_rate);
      const ah = s.after_hours;
      leaders.append(
        el('div', { class: 'leader' },
          el('div', { class: 'leader-name', text: s.name || '—' }),
          el('div', { class: 'leader-price', text: fmtPrice(s.price) }),
          el('div', { class: 'leader-rate ' + cls, text: `${fmtChange(s.change)} (${fmtPct(s.change_rate)})` }),
          el('div', { class: 'leader-meta' },
            el('span', { text: `거래대금 ${fmtMoney(s.value)}` }),
            el('span', { text: `거래량 ${fmtVolume(s.volume)}` }),
            ah && ah.price !== s.price ? el('span', { text: `시간외 ${fmtPrice(ah.price)} (${fmtPct(ah.change_rate)})` }) : null,
            s.market ? el('span', { text: s.market }) : null
          )
        )
      );
    }
  }

  /* ---------------- 렌더: 주도섹터 ---------------- */
  function renderSector() {
    const market = state.sectorMarket;
    const payload = (state.data.ranking && state.data.ranking[market]) || {};
    const marketName = market === 'KOSPI' ? '코스피' : '코스닥';

    const valueRows = (payload.trading_value || []).filter(
      (r) => !state.riseOnly || (r.change_rate || 0) >= 4
    );
    buildStockTable($('#valueTable'), valueRows.slice(0, 20), {
      cols: ['현재가', '등락률', '거래대금', '거래량', '시가총액'],
      empty: state.riseOnly ? '상승률 4% 이상인 거래대금 상위 종목이 없습니다.' : '거래대금 데이터가 없습니다.',
    });

    const gainers = (payload.gainers || []).filter((r) => (r.change_rate || 0) >= 4);
    $('#gainersSub').textContent = `4% 이상 · ${marketName}`;
    buildStockTable($('#gainersTable'), gainers.slice(0, 20), {
      cols: ['등락률', '현재가', '거래대금'],
      empty: '상승률 4% 이상 종목이 없습니다.',
    });

    renderIndustries();
    renderThemes();
  }

  function renderIndustries() {
    const host = $('#industryGrid');
    host.innerHTML = '';
    const items = ((state.data.sectors || {}).industries || []).slice(0, 12);
    if (!items.length) {
      host.append(el('div', { class: 'data-error', text: '업종 데이터가 없습니다.' }));
      return;
    }
    for (const it of items) {
      const cls = dirClass(it.change_rate);
      host.append(
        el('div', { class: 'sector-chip' },
          el('div', { class: 'sc-name', title: it.name, text: it.name }),
          el('div', { class: `sc-rate ${cls}`, text: fmtPct(it.change_rate) }),
          el('div', { class: 'sc-counts', text: `▲${nf(it.rising || 0)} ▼${nf(it.falling || 0)} · ${fmtMoney(it.value)}` })
        )
      );
    }
  }

  function renderThemes() {
    const host = $('#themeList');
    host.innerHTML = '';
    const sectors = state.data.sectors || {};
    const themes = (sectors.themes || []).slice(0, 12);
    const details = sectors.theme_details || {};

    if (!themes.length) {
      host.append(el('div', { class: 'data-error', text: '테마 데이터가 없습니다.' }));
      return;
    }

    for (const t of themes) {
      const cls = dirClass(t.change_rate);
      const detail = details[String(t.code)];
      const item = el('div', { class: 'theme-item' });
      const btn = el('button', { class: 'theme-btn', type: 'button', 'aria-expanded': 'false' },
        el('span', { class: 't-rank', text: nf(t.rank || 0) }),
        el('span', { class: 't-name', text: t.name }),
        el('span', { class: `t-rate ${cls}`, text: fmtPct(t.change_rate) }),
        el('span', { class: 't-toggle', text: detail ? '▾' : '' })
      );
      item.append(btn);

      if (detail) {
        const body = el('div', { class: 'theme-body' });
        if (detail.description) {
          body.append(el('p', { class: 'theme-desc', text: detail.description }));
        }
        const stocks = el('div', { class: 'theme-stocks' });
        for (const s of detail.stocks || []) {
          const scls = dirClass(s.change_rate);
          stocks.append(
            el('div', { class: 'theme-stock' },
              el('span', { class: 'ts-name', text: s.name }),
              el('span', { class: scls, text: fmtPct(s.change_rate) })
            )
          );
        }
        body.append(stocks);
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

  /* ---------------- 렌더: 증시 일정 ---------------- */
  const KEY_CATS = ['economicIndicators', 'holiday', 'expiration'];

  function renderCalendar() {
    const cal = state.data.calendar || {};
    const range = cal[state.calRange] || { events: [] };
    const host = $('#calendarList');
    host.innerHTML = '';

    // 다음 주요 일정 요약
    const today = todayISO();
    const upcoming = (range.events || [])
      .filter((e) => e.date >= today && KEY_CATS.includes(e.category))
      .slice(0, 3);

    if (upcoming.length) {
      const strip = el('div', { class: 'card' },
        el('div', { class: 'card-head' }, el('h3', { text: '가장 가까운 주요 일정' }))
      );
      const ul = el('ul', { class: 'cal-events' });
      for (const e of upcoming) {
        ul.append(calendarRow(e, true));
      }
      strip.append(ul);
      host.append(strip);
    }

    const events = (range.events || []).filter((e) => state.calCats.has(e.category));
    if (!events.length) {
      host.append(el('div', { class: 'data-error', text: '선택한 조건의 일정이 없습니다. 위 필터를 조정해 보세요.' }));
      return;
    }

    const byDate = new Map();
    for (const e of events) {
      if (!byDate.has(e.date)) byDate.set(e.date, []);
      byDate.get(e.date).push(e);
    }

    for (const [iso, list] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const info = dateLabel(iso);
      const day = el('div', { class: `cal-day ${iso < today ? 'is-past' : ''}` });
      const head = el('div', { class: 'cal-day-head' },
        el('span', { class: 'd-date', text: info.date }),
        el('span', { class: 'd-dow', text: `${info.dow}요일` }),
        iso === today ? el('span', { class: 'd-today', text: '오늘' }) : null,
        el('span', { class: 'd-dow', text: `${list.length}건` })
      );
      const ul = el('ul', { class: 'cal-events' });
      for (const e of list) ul.append(calendarRow(e));
      day.append(head, ul);
      host.append(day);
    }
  }

  function calendarRow(e, compact = false) {
    const impText = e.importance === 'very_high' ? '★★★' : e.importance === 'high' ? '★★' : e.importance === 'medium' ? '★' : '';
    const title = el('div', { class: 'cal-title' },
      e.nation ? el('span', { class: `flag ${e.nation}`, text: e.nation_label || e.nation }) : null,
      el('span', { text: e.title || '—' })
    );
    const sub = e.subtitle ? el('div', { class: 'cal-sub', text: e.subtitle }) : null;
    const vals = (e.information || []).length
      ? el('div', { class: 'cal-values' },
          (e.information || []).map((i) =>
            el('span', { class: 'cal-val', text: `${i.label} ${i.value ?? '—'}${i.badge ? ` (${i.badge})` : ''}` })
          )
        )
      : null;

    return el('li', { class: 'cal-event' },
      el('span', { class: 'cal-time', text: compact ? `${shortDate(e.date)}${e.time ? ' ' + e.time : ''}` : (e.time || '—') }),
      el('div', {}, title, sub, vals),
      el('span', { class: 'cal-imp', text: impText })
    );
  }

  /* ---------------- 렌더 전체 ---------------- */
  function renderAll() {
    renderMeta();
    renderFlow();
    renderMarket();
    renderSector();
    renderCalendar();
  }

  /* ---------------- 이벤트 연결 ---------------- */
  function bindTabs() {
    const tabs = $$('.tab');
    tabs.forEach((tab) => {
      tab.addEventListener('click', (ev) => {
        ev.preventDefault();
        const target = document.getElementById(tab.dataset.target);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    const sections = $$('.section');
    const setActive = (id) => {
      tabs.forEach((t) => t.classList.toggle('is-active', t.dataset.target === id));
    };

    // 스크롤 위치에 따라 현재 섹션을 표시 (긴 섹션에서도 바로 반응)
    let ticking = false;
    const syncActive = () => {
      ticking = false;
      const line = window.scrollY + 150;
      let current = sections.length ? sections[0].id : null;
      for (const s of sections) {
        if (s.offsetTop <= line) current = s.id;
      }
      if (current) setActive(current);
    };
    window.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(syncActive);
    }, { passive: true });
    window.addEventListener('resize', syncActive);
    syncActive();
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

    $('#calRangeSeg').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-btn');
      if (!btn) return;
      state.calRange = btn.dataset.range;
      $$('#calRangeSeg .seg-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderCalendar();
    });

    $('#calChips').addEventListener('click', (ev) => {
      const chip = ev.target.closest('.chip');
      if (!chip) return;
      const cat = chip.dataset.cat;
      if (cat === 'key') {
        state.calCats = new Set(KEY_CATS);
      } else if (state.calCats.has(cat)) {
        state.calCats.delete(cat);
      } else {
        state.calCats.add(cat);
      }
      syncCalChips();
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
  }

  function syncCalChips() {
    const isKey = KEY_CATS.every((c) => state.calCats.has(c)) && state.calCats.size === KEY_CATS.length;
    $$('#calChips .chip').forEach((chip) => {
      const cat = chip.dataset.cat;
      const active = cat === 'key' ? isKey : state.calCats.has(cat);
      chip.classList.toggle('is-active', active);
    });
  }

  /* ---------------- 시작 ---------------- */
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
