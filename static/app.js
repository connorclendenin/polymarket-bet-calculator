const WALLET_KEY = "pmbc_wallet_address";
const REFRESH_MS = 30000;
let liveOn = true;
let refreshTimer = null;
let latestGames = [];
let latestPaperSummary = null;

// The leagues Connor bets on; they lead the list.
const PRIORITY_LEAGUES = new Set(["nba", "nfl", "cfb"]);

function sortByGameStart(rows) {
  // Chronological, soonest first — a live game's game_start is already in
  // the past, so live games naturally sort to the very top. Rows with no
  // parseable start time sort last rather than first.
  return rows.slice().sort((a, b) => {
    const ta = Date.parse(a.game_start);
    const tb = Date.parse(b.game_start);
    const va = Number.isNaN(ta) ? Infinity : ta;
    const vb = Number.isNaN(tb) ? Infinity : tb;
    return va - vb;
  });
}

function pct(p) {
  return p === null || p === undefined ? "—" : `${Math.round(p * 100)}%`;
}

// ---------- Shared interactive line chart ----------
// One hand-rolled SVG chart builder reused by every chart in the app
// (balance history, capital flow, real-vs-paper comparison, wallet P/L).
// Adds a gradient area fill, light gridlines, and a hover crosshair +
// tooltip driven by a single delegated mousemove listener (see
// initChartInteractivity below) rather than per-chart event wiring, so it
// survives every innerHTML re-render on each 30s poll without re-binding.

let _chartIdCounter = 0;

function buildInteractiveLineChart(points, opts) {
  const { w, h, pad, color } = opts;
  if (!points.length) return "";
  const chartId = `ichart-${++_chartIdCounter}`;

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${points[points.length - 1].x.toFixed(1)},${(h - pad).toFixed(1)} L${points[0].x.toFixed(1)},${(h - pad).toFixed(1)} Z`;

  const gridLines = [0.25, 0.5, 0.75]
    .map((f) => {
      const y = (pad + f * (h - 2 * pad)).toFixed(1);
      return `<line x1="${pad}" y1="${y}" x2="${w - pad}" y2="${y}" class="chart-grid-line" />`;
    })
    .join("");

  const extraLines = (opts.extraLines || [])
    .map(
      (l) =>
        `<line x1="${pad}" y1="${l.y}" x2="${w - pad}" y2="${l.y}" stroke="${l.color || "var(--border-strong)"}" stroke-width="${l.width || 1}" ${l.dashed ? 'stroke-dasharray="5 4"' : ""} vector-effect="non-scaling-stroke" />`
    )
    .join("");

  const pointsData = JSON.stringify(points.map((p) => ({ x: p.x, y: p.y, value: p.value, label: p.label }))).replace(/'/g, "&apos;");

  // The latest point is always marked and labeled, no hover needed. Drawn in
  // HTML because the svg stretches to fit and would distort text and dots.
  const latest = points[points.length - 1];
  const latestMarker = `
    <div class="chart-latest" style="left:${((latest.x / w) * 100).toFixed(2)}%;top:${((latest.y / h) * 100).toFixed(2)}%;color:${color}">
      <span class="${latest.y - pad > 16 ? "" : "is-below"}">${latest.value}</span>
    </div>`;

  return `
    <div class="chart-wrap">
      <svg viewBox="0 0 ${w} ${h}" class="pnl-chart interactive-chart" preserveAspectRatio="none" data-points='${pointsData}'>
        <defs>
          <linearGradient id="${chartId}-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${color}" stop-opacity="0.16" />
            <stop offset="100%" stop-color="${color}" stop-opacity="0" />
          </linearGradient>
        </defs>
        ${gridLines}
        ${extraLines}
        <path d="${areaPath}" fill="url(#${chartId}-fill)" stroke="none" />
        <path d="${linePath}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke" />
        <line class="chart-crosshair" x1="0" y1="${pad}" x2="0" y2="${h - pad}" visibility="hidden" vector-effect="non-scaling-stroke" />
        <circle class="chart-hover-dot" r="4" fill="${color}" visibility="hidden" vector-effect="non-scaling-stroke" />
      </svg>
      ${latestMarker}
      <div class="chart-tooltip" hidden></div>
    </div>`;
}

function _hideChartHover(svg) {
  const crosshair = svg.querySelector(".chart-crosshair");
  const dot = svg.querySelector(".chart-hover-dot");
  if (crosshair) crosshair.setAttribute("visibility", "hidden");
  if (dot) dot.setAttribute("visibility", "hidden");
  const wrap = svg.closest(".chart-wrap");
  const tooltip = wrap && wrap.querySelector(".chart-tooltip");
  if (tooltip) tooltip.hidden = true;
}

function _handleChartHover(svg, clientX, clientY) {
  let points;
  try {
    points = JSON.parse(svg.getAttribute("data-points"));
  } catch {
    return;
  }
  if (!points || !points.length) return;

  const rect = svg.getBoundingClientRect();
  if (rect.width === 0) return;
  const viewBox = svg.viewBox.baseVal;
  const mouseX = ((clientX - rect.left) / rect.width) * viewBox.width;

  let nearest = points[0];
  let minDist = Infinity;
  for (const p of points) {
    const d = Math.abs(p.x - mouseX);
    if (d < minDist) {
      minDist = d;
      nearest = p;
    }
  }

  const crosshair = svg.querySelector(".chart-crosshair");
  const dot = svg.querySelector(".chart-hover-dot");
  crosshair.setAttribute("x1", nearest.x);
  crosshair.setAttribute("x2", nearest.x);
  crosshair.setAttribute("visibility", "visible");
  dot.setAttribute("cx", nearest.x);
  dot.setAttribute("cy", nearest.y);
  dot.setAttribute("visibility", "visible");

  const wrap = svg.closest(".chart-wrap");
  const tooltip = wrap.querySelector(".chart-tooltip");
  tooltip.innerHTML = `<div class="chart-tooltip-value">${nearest.value}</div><div class="chart-tooltip-label">${nearest.label}</div>`;
  tooltip.hidden = false;

  const wrapRect = wrap.getBoundingClientRect();
  const tipWidth = tooltip.offsetWidth || 130;
  let left = clientX - wrapRect.left + 14;
  if (left + tipWidth > wrapRect.width) left = clientX - wrapRect.left - tipWidth - 14;
  let top = clientY - wrapRect.top - 10;
  tooltip.style.left = `${Math.max(0, left)}px`;
  tooltip.style.top = `${Math.max(0, top)}px`;
}

function initChartInteractivity() {
  document.addEventListener("mousemove", (e) => {
    const hovered = e.target.closest && e.target.closest(".interactive-chart");
    document.querySelectorAll(".interactive-chart").forEach((el) => {
      if (el !== hovered) _hideChartHover(el);
    });
    if (hovered) _handleChartHover(hovered, e.clientX, e.clientY);
  });
}

// Replaces an element's content without closing the <details> the user has
// open; every section re-renders on each 30s refresh.
function setHtml(el, html) {
  const open = new Set([...el.querySelectorAll("details[open]")].map((d) => d.dataset.key));
  el.innerHTML = html;
  el.querySelectorAll("details").forEach((d) => {
    if (open.has(d.dataset.key)) d.open = true;
  });
}

function showTab() {
  const target = document.getElementById(`tab-${location.hash.slice(1)}`) || document.getElementById("tab-bets");
  document.querySelectorAll(".tab").forEach((tab) => (tab.hidden = tab !== target));
  document.querySelectorAll(".tab-link").forEach((link) =>
    link.classList.toggle("active", `tab-${link.hash.slice(1)}` === target.id)
  );
  window.scrollTo(0, 0);
}

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function selectedLeagues() {
  return Array.from(document.querySelectorAll("#league-filters input:checked")).map(
    (el) => el.value
  );
}

function renderOppList(panelId, listId, rows, cardFn) {
  document.getElementById(panelId).hidden = !rows.length;
  document.getElementById(listId).innerHTML = rows.map(cardFn).join("");
}

function arbCard(r) {
  return `
    <div class="opp-card">
      <div>
        <div class="matchup">${r.title}</div>
        <div class="sub">${r.league.toUpperCase()} · ${fmtTime(r.game_start)} · buy all outcomes for $${r.arbitrage.cost_to_buy_all_outcomes.toFixed(3)}, payout $1.00</div>
      </div>
      <div class="metric good">+${r.arbitrage.roi_pct.toFixed(2)}%</div>
      <a class="open-link" href="${r.polymarket_url}" target="_blank" rel="noopener">Polymarket ↗</a>
    </div>`;
}

function valueCard(r) {
  const best = r.value_bets.reduce((a, b) => (a.edge > b.edge ? a : b));
  return `
    <div class="opp-card">
      <div>
        <div class="matchup">${r.title}</div>
        <div class="sub">${r.league.toUpperCase()} · ${best.outcome} priced ${pct(best.polymarket_ask)} on Polymarket vs. ${pct(best.sportsbook_prob)} at sportsbooks</div>
      </div>
      <div class="metric warn">+${(best.edge * 100).toFixed(1)}pt</div>
      <a class="open-link" href="${r.polymarket_url}" target="_blank" rel="noopener">Polymarket ↗</a>
    </div>`;
}

function stakeAndPositionNote(r, signal) {
  const parts = [];
  if (signal.suggested_stake !== undefined) {
    parts.push(`<span class="stake-note">Suggested stake: $${signal.suggested_stake.toFixed(2)} (${(signal.suggested_stake_pct * 100).toFixed(1)}% of buying power)</span>`);
  } else if (r.balance_too_low) {
    parts.push(`<span class="stake-note muted">Balance too low to size a stake</span>`);
  }
  if (r.your_position) {
    const p = r.your_position;
    if (p.conflicts === true) {
      parts.push(`<span class="position-note conflict">⚠ You hold ${p.outcome} — opposite this signal</span>`);
    } else if (p.conflicts === false) {
      parts.push(`<span class="position-note match">✓ You already hold this</span>`);
    } else {
      parts.push(`<span class="position-note">You have a position in this market</span>`);
    }
  }
  return parts.length ? `<div class="stake-row">${parts.join("")}</div>` : "";
}



function buildTrackerSpark(timeline, matchedSide) {
  const w = 280;
  const h = 50;
  const vals = timeline.map((p) => {
    const v = matchedSide ? p.your_win_pct : p.home_win_pct;
    return v === null || v === undefined ? 0.5 : v;
  });
  const xScale = (i) => (i / Math.max(1, vals.length - 1)) * w;
  const yScale = (v) => h - v * h;
  const path = vals.map((v, i) => `${i === 0 ? "M" : "L"}${xScale(i).toFixed(1)},${yScale(v).toFixed(1)}`).join(" ");
  const lineColor = vals[vals.length - 1] >= 0.5 ? "var(--green)" : "var(--red)";
  return `
    <svg viewBox="0 0 ${w} ${h}" class="tracker-spark" preserveAspectRatio="none">
      <line x1="0" y1="${yScale(0.5)}" x2="${w}" y2="${yScale(0.5)}" class="zero-line" />
      <path d="${path}" fill="none" stroke="${lineColor}" stroke-width="2" vector-effect="non-scaling-stroke" />
    </svg>`;
}

function trackerCardPerPlay(r, t) {
  const timeline = t.timeline;
  const last = timeline[timeline.length - 1];
  const sideLabel = t.matched_side === "home" ? t.home_team : t.matched_side === "away" ? t.away_team : null;
  const currentPct = sideLabel ? last.your_win_pct : last.home_win_pct;

  const plays = timeline
    .slice()
    .reverse()
    .slice(0, 15)
    .map((p) => {
      const playPct = sideLabel ? p.your_win_pct : p.home_win_pct;
      const scoreTag = p.scoring_play ? '<span class="tag">Score</span>' : "";
      const when = [p.period, p.clock].filter(Boolean).join(" · ");
      return `
      <div class="play-row">
        <div class="play-meta">${when} ${scoreTag}</div>
        <div class="play-text">${p.text}</div>
        <div class="play-pct">${pct(playPct)}</div>
      </div>`;
    })
    .join("");

  return `
    <div class="opp-card tracker-card">
      <div>
        <div class="matchup">${r.title} </div>
        <div class="sub">${r.league.toUpperCase()} · ${r.live_score ? `${r.live_score.away}-${r.live_score.home} (${r.live_score.detail})` : ""}${sideLabel ? ` · tracking ${sideLabel}` : " · showing the home team, because your side couldn't be confirmed"}</div>
        ${buildTrackerSpark(timeline, !!sideLabel)}
        <div class="play-feed">${plays}</div>
      </div>
      <div class="big-stat">
        <div class="big-stat-value">${pct(currentPct)}</div>
        <div class="stat-label">${sideLabel ? "your side" : "home team"} win chance</div>
      </div>
    </div>`;
}

function trackerCardScoreBased(r, t) {
  const sideLabel = t.matched_side === "home" ? t.home_team : t.matched_side === "away" ? t.away_team : null;
  return `
    <div class="opp-card tracker-card">
      <div>
        <div class="matchup">${r.title} </div>
        <div class="sub">${r.league.toUpperCase()} · ${r.live_score ? `${r.live_score.away}-${r.live_score.home} (${t.live_detail || r.live_score.detail})` : ""}${sideLabel ? ` · tracking ${sideLabel}` : " · showing the home team, because your side couldn't be confirmed"}</div>
        <div class="sub">Follows the market price at each scan.</div>
      </div>
      <div class="big-stat">
        <div class="big-stat-value">${pct(t.current_your_pct)}</div>
        <div class="stat-label">${sideLabel ? "your side" : "home team"} win chance</div>
      </div>
    </div>`;
}

function trackerCard(r) {
  const t = r.position_tracker;
  return t.basis === "per_play" ? trackerCardPerPlay(r, t) : trackerCardScoreBased(r, t);
}

function statsRow(label, home, away, fmt) {
  if (home === undefined && away === undefined) return "";
  return `<tr><th>${label}</th><td>${fmt(away)}</td><td>${fmt(home)}</td></tr>`;
}

function buildDetailsPanel(row, awayOut, homeOut) {
  const ap = awayOut.profile;
  const hp = homeOut.profile;
  if (!ap || !hp) {
    const reason = row.model_basis === "insufficient_data" ? "No usable price on this game yet." : "No team stats for this matchup.";
    return `<div>${reason}</div>`;
  }
  const p = (v) => (v === undefined || v === null ? "—" : `${Math.round(v * 100)}%`);
  const n = (v) => (v === undefined || v === null ? "—" : v);
  return `
    <table>
      <thead><tr><th></th><th>${awayOut.name}</th><th>${homeOut.name}</th></tr></thead>
      <tbody>
        ${statsRow("Season W%", hp.season_win_pct, ap.season_win_pct, p)}
        ${statsRow("Home/Road W%", hp.home_win_pct, ap.away_win_pct, p)}
        ${statsRow("Last 10 W%", hp.last10_win_pct, ap.last10_win_pct, p)}
        ${statsRow("Avg pts for", hp.avg_points_for, ap.avg_points_for, n)}
        ${statsRow("Avg pts against", hp.avg_points_against, ap.avg_points_against, n)}
        ${statsRow("Avg margin", hp.avg_margin, ap.avg_margin, n)}
      </tbody>
    </table>
    <p>Team stats are context only. The win chance comes from market prices.</p>`;
}

function teamPctRow(outcome, winPct, isFavorite) {
  const logo = outcome.logo
    ? `<img class="team-logo" src="${outcome.logo}" alt="">`
    : '<span class="team-logo"></span>';
  const price = outcome.best_ask === null || outcome.best_ask === undefined ? "" : `${Math.round(outcome.best_ask * 100)}¢`;
  return `
    <div class="team-row${isFavorite ? " is-favorite" : ""}">
      ${logo}
      <span class="team-name">${outcome.name}</span>
      <span class="team-price">${price}</span>
      <span class="team-pct">${pct(winPct)}</span>
    </div>`;
}

function pickNote(row) {
  const s = row.lock || row.underdog_bet;
  if (!s) return "";
  return `
    <div class="pick">
      <strong>${s.outcome}</strong> costs ${(s.cost * 100).toFixed(1)}¢ with the fee and has a ${(s.confidence * 100).toFixed(1)}% chance
      <span class="pnl-pos">+${(s.edge * 100).toFixed(1)} pts</span>
    </div>
    ${stakeAndPositionNote(row, s)}`;
}

function renderGameCard(row, template) {
  const node = template.content.cloneNode(true);
  const away = row.outcomes.find((o) => o.home_away === "away") || row.outcomes[0];
  const home = row.outcomes.find((o) => o.home_away === "home") || row.outcomes[1];
  const isLive = row.status === "live";
  const [awayPct, homePct] = [away, home].map((o) => (isLive ? o.live_prob : o.model_prob));

  node.querySelector(".league-badge").textContent = row.league.toUpperCase();
  const statusEl = node.querySelector(".status-badge");
  if (isLive) {
    const score = row.live_score ? ` ${row.live_score.away}-${row.live_score.home} · ${row.live_score.detail}` : "";
    statusEl.classList.add("is-live");
    statusEl.innerHTML = `<span class="dot-live"></span> Live${score}`;
  } else {
    statusEl.textContent = fmtTime(row.game_start);
  }

  node.querySelector(".team-rows").innerHTML =
    teamPctRow(away, awayPct, awayPct > homePct) + teamPctRow(home, homePct, homePct > awayPct);
  const bar = node.querySelector(".split-bar");
  if (awayPct === undefined) bar.remove();
  else bar.firstElementChild.style.width = `${awayPct * 100}%`;
  node.querySelector(".card-pick").innerHTML = pickNote(row);

  const details = node.querySelector(".card-details");
  details.dataset.key = `game-${row.event_id}`;
  details.querySelector("summary").textContent = WIN_CHANCE_SOURCES[row.model_basis] || "No price yet";
  details.querySelector(".details-panel").innerHTML = buildDetailsPanel(row, away, home);
  node.querySelector(".open-link").href = row.polymarket_url;
  return node;
}

function matchesSearch(row, query) {
  if (!query) return true;
  const haystack = [row.title, row.league, ...row.outcomes.map((o) => o.name)]
    .join(" ")
    .toLowerCase();
  // every space-separated word in the query must appear somewhere, so
  // "chiefs bills" matches "Chiefs vs. Bills" regardless of word order.
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

function renderGameCards(gridId, rows, emptyText) {
  const grid = document.getElementById(gridId);
  const template = document.getElementById("game-card-template");
  const open = new Set([...grid.querySelectorAll("details[open]")].map((d) => d.dataset.key));
  grid.replaceChildren(...rows.map((row) => renderGameCard(row, template)));
  grid.querySelectorAll("details").forEach((d) => (d.open = open.has(d.dataset.key)));
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = emptyText;
    grid.appendChild(empty);
  }
}

// The full game list only opens for a search or "Live only"; otherwise the
// page sticks to the games in "Worth betting on".
function renderFilteredGames() {
  const query = document.getElementById("matchup-search").value.trim();
  const liveOnly = document.getElementById("live-only-filter").checked;
  document.getElementById("games-panel").hidden = !query && !liveOnly;
  if (!query && !liveOnly) return;

  const filtered = latestGames.filter(
    (row) => matchesSearch(row, query) && (!liveOnly || row.status === "live")
  );
  document.getElementById("game-count").textContent = filtered.length;
  renderGameCards(
    "games-grid",
    filtered,
    `No ${liveOnly ? "live " : ""}games${query ? ` matching "${query}"` : " right now"}.`
  );
}

// Worth betting = the win chance beats the price plus the trading fee.
function isWorthBetting(row) {
  return Boolean(row.underdog_bet || row.lock || (row.value_bets && row.value_bets.length));
}

function renderWorthBetting(games) {
  const worth = games.filter(isWorthBetting);
  // NBA, NFL and CFB first; each group keeps its start-time order.
  worth.sort((a, b) => PRIORITY_LEAGUES.has(b.league) - PRIORITY_LEAGUES.has(a.league));
  const comparable = games.filter((row) => row.model_basis === "market+sportsbook").length;
  document.getElementById("worth-count").textContent = worth.length || "";
  renderGameCards(
    "worth-grid",
    worth,
    `Nothing right now. None of the ${comparable} games with a DraftKings line is cheap enough to beat the trading fee. Search any team to see its odds.`
  );
}

const WIN_CHANCE_SOURCES = {
  "market+sportsbook": "Polymarket + DraftKings",
  market: "Polymarket only",
  sportsbook: "DraftKings only",
};

function buildBalanceChart(history) {
  if (history.length < 2) {
    return '<div class="empty-state">No settled bets yet — the chart fills in as games finish.</div>';
  }
  const w = 680;
  const h = 170;
  const pad = 30;
  const ys = history.map((p) => p.balance);
  const yMin = Math.min(...ys, 0);
  const yMax = Math.max(...ys);
  const xScale = (i) => pad + (i / (history.length - 1)) * (w - 2 * pad);
  const yScale = (v) => (yMax === yMin ? h / 2 : h - pad - ((v - yMin) / (yMax - yMin)) * (h - 2 * pad));

  const startY = yScale(history[0].balance);
  const last = history[history.length - 1];
  const lineColor = last.balance >= history[0].balance ? "var(--green)" : "var(--red)";
  const lastSettled = history.filter((p) => p.timestamp).slice(-1)[0];

  const points = history.map((p, i) => ({
    x: xScale(i),
    y: yScale(p.balance),
    value: `$${p.balance.toFixed(2)}`,
    label: p.timestamp ? fmtTime(p.timestamp) : "Start",
  }));

  const chart = buildInteractiveLineChart(points, {
    w,
    h,
    pad,
    color: lineColor,
    extraLines: [{ y: startY.toFixed(1), dashed: true }],
  });

  return `
    ${chart}
    <div class="chart-axis-labels"><span>Start · $${history[0].balance.toFixed(2)}</span><span>${lastSettled ? fmtTime(lastSettled.timestamp) : ""}</span></div>`;
}

function buildCalibrationTable(calibration) {
  if (!calibration.length) {
    return '<div class="empty-state">Not enough settled bets yet to check calibration.</div>';
  }
  const rows = calibration
    .map((c) => {
      const diff = c.actual_win_rate - c.avg_predicted_confidence;
      const diffClass = Math.abs(diff) <= 0.1 ? "pnl-pos" : "pnl-neg";
      return `
      <tr>
        <td>${c.range}</td>
        <td>${pct(c.avg_predicted_confidence)}</td>
        <td>${pct(c.actual_win_rate)}</td>
        <td class="${diffClass}">${diff >= 0 ? "+" : ""}${(diff * 100).toFixed(1)}pt</td>
        <td>${c.count}</td>
      </tr>`;
    })
    .join("");
  return `
    <table>
      <thead><tr><th>Range</th><th>Predicted</th><th>Won</th><th>Gap</th><th>Bets</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildSegmentTable(segments) {
  if (!segments.length) {
    return '<div class="empty-state">Not enough settled bets yet to size up any bet type.</div>';
  }
  const rows = segments
    .map((s) => {
      const pnlClass = s.pnl > 0 ? "pnl-pos" : s.pnl < 0 ? "pnl-neg" : "";
      const roiClass = s.roi_pct > 0 ? "pnl-pos" : s.roi_pct < 0 ? "pnl-neg" : "";
      const roiStr = s.roi_pct === null || s.roi_pct === undefined ? "—" : (s.roi_pct >= 0 ? "+" : "") + s.roi_pct.toFixed(1) + "%";
      const statusClass = s.paused ? "lost" : "won";
      const statusLabel = s.paused ? "paused" : "active";
      return `
      <tr>
        <td>${s.signal_type} · ${s.league.toUpperCase()}</td>
        <td>${pct(s.win_rate)}</td>
        <td class="${roiClass}">${roiStr}</td>
        <td class="${pnlClass}">${money(s.pnl)}</td>
        <td>${s.count}</td>
        <td><span class="tag ${statusClass}">${statusLabel}</span></td>
      </tr>`;
    })
    .join("");
  return `
    <table>
      <thead><tr><th>Bet type</th><th>Win rate</th><th>ROI</th><th>P/L</th><th>Settled</th><th>Status</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildBetHistory(bets) {
  if (!bets.length) return '<div class="empty-state">No bets placed yet — they appear automatically as signals come up.</div>';
  const rows = bets
    .slice(0, 25)
    .map((b) => {
      const pnlStr = b.pnl === null || b.pnl === undefined ? "—" : money(b.pnl);
      const pnlClass = b.pnl > 0 ? "pnl-pos" : b.pnl < 0 ? "pnl-neg" : "";
      return `
      <tr>
        <td><a href="${b.polymarket_url}" target="_blank" rel="noopener">${b.title}</a></td>
        <td>${b.outcome}</td>
        <td>${b.signal_type}</td>
        <td>${pct(b.confidence)}</td>
        <td>$${b.price.toFixed(3)}</td>
        <td>$${b.stake.toFixed(2)}</td>
        <td><span class="tag ${b.status}">${b.status}</span></td>
        <td class="${pnlClass}">${pnlStr}</td>
      </tr>`;
    })
    .join("");
  return `
    <table>
      <thead><tr><th>Game</th><th>Bet</th><th>Signal</th><th>Confidence</th><th>Price</th><th>Stake</th><th>Status</th><th>P/L</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildStrategyComparisonTable(strategies) {
  if (!strategies || !strategies.length) return "";
  const names = Object.fromEntries(ACCOUNT_ORDER);
  const rows = strategies
    .map((s) => {
      const roi = s.roi_pct === null ? "—" : `${s.roi_pct >= 0 ? "+" : ""}${s.roi_pct.toFixed(1)}%`;
      return `
      <tr>
        <td><strong>${names[s.strategy_id] || s.label}</strong></td>
        <td>$${s.balance.toFixed(2)}</td>
        <td class="${s.roi_pct > 0 ? "pnl-pos" : s.roi_pct < 0 ? "pnl-neg" : ""}">${roi}</td>
        <td>${s.win_rate === null ? "—" : pct(s.win_rate)}</td>
        <td>${s.settled_count}</td>
        <td>${s.pending_count}</td>
      </tr>`;
    })
    .join("");
  return `
    <div class="card table-wrap"><table>
      <thead><tr><th>Account</th><th>Balance</th><th>ROI</th><th>Won</th><th>Settled</th><th>Pending</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

function buildAccountCard(strategyId, label, data) {
  const section = (key, title, body) => `
    <details class="fold" data-key="${strategyId}-${key}"><summary>${title}</summary><div class="table-wrap">${body}</div></details>`;
  return `
    <div class="card">
      <h3>${label}</h3>
      ${buildBalanceChart(data.history)}
      ${section("calibration", "Predicted vs. actual win rate", buildCalibrationTable(data.calibration))}
      ${section("segments", "Results by bet type", buildSegmentTable(data.segment_performance || []))}
      ${section("bets", "Recent bets", buildBetHistory(data.bets))}
    </div>`;
}

const ACCOUNT_ORDER = [
  ["underdogs", "Underdogs"],
  ["locks", "Locks"],
  ["combined", "Combined"],
];

async function refreshPaperTrading() {
  const el = document.getElementById("paper-body");
  try {
    const resp = await fetch("/api/paper");
    const data = await resp.json();
    latestPaperSummary = data.accounts && data.accounts.combined;
    const cards = ACCOUNT_ORDER.map(([id, label]) =>
      data.accounts && data.accounts[id] ? buildAccountCard(id, label, data.accounts[id]) : ""
    ).join("");
    setHtml(el, `${buildStrategyComparisonTable(data.strategy_comparison)}<div class="paper-grid">${cards}</div>`);
  } catch (err) {
    el.innerHTML = '<div class="empty-state">Couldn\'t load paper trading data.</div>';
  }
}

async function refreshScan() {
  const leagues = selectedLeagues();
  const params = leagues.length ? `?leagues=${leagues.join(",")}` : "";
  try {
    const resp = await fetch(`/api/scan${params}`);
    const data = await resp.json();
    if (data.error) {
      document.getElementById("last-updated").textContent = data.error;
      await refreshPaperTrading();
      refreshUsAccount();
      return;
    }

    renderOppList("arb-panel", "arb-list", data.arbitrage_opportunities || [], arbCard);
    if (data.odds_configured) renderOppList("value-panel", "value-list", data.value_opportunities || [], valueCard);

    const tracked = (data.games || []).filter((g) => g.position_tracker);
    renderOppList("tracker-panel", "tracker-list", tracked, trackerCard);

    latestGames = sortByGameStart(data.games || []);
    renderFilteredGames();
    renderWorthBetting(latestGames);

    document.getElementById("last-updated").textContent = data.scan_computed_at
      ? `Odds as of ${fmtTime(data.scan_computed_at)}`
      : `Odds as of ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    document.getElementById("last-updated").textContent = "Update failed, retrying…";
  }
  await refreshPaperTrading();
  refreshUsAccount();
}

function scheduleRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  if (!liveOn) return;
  refreshTimer = setInterval(() => {
    if (!document.hidden) refreshScan();
  }, REFRESH_MS);
}

function buildProfitChart(profitHistory) {
  if (!profitHistory || !profitHistory.length) {
    return '<div class="empty-state">No resolved positions yet — this fills in as your real bets settle.</div>';
  }
  const w = 680;
  const h = 170;
  const pad = 30;
  const ys = profitHistory.map((p) => p.cumulative_profit);
  const yMin = Math.min(...ys, 0);
  const yMax = Math.max(...ys, 0);
  const n = profitHistory.length;
  const xScale = (i) => (n === 1 ? pad : pad + (i / (n - 1)) * (w - 2 * pad));
  const yScale = (v) => (yMax === yMin ? h / 2 : h - pad - ((v - yMin) / (yMax - yMin)) * (h - 2 * pad));

  const zeroY = yScale(0);
  const last = profitHistory[n - 1];
  const lineColor = last.cumulative_profit >= 0 ? "var(--green)" : "var(--red)";

  const chartPoints = profitHistory.map((p, i) => ({
    x: xScale(i),
    y: yScale(p.cumulative_profit),
    value: money(p.cumulative_profit),
    label: `${p.label} · ${fmtTime(p.timestamp)}`,
  }));

  const chart = buildInteractiveLineChart(chartPoints, {
    w,
    h,
    pad,
    color: lineColor,
    extraLines: [{ y: zeroY.toFixed(1), dashed: true }],
  });

  return `
    ${chart}
    <div class="chart-axis-labels"><span>${fmtTime(profitHistory[0].timestamp)}</span><span>Latest</span></div>
    <div class="chart-caption">
      ${n.toLocaleString()} closed bets, sold early or settled, after fees. Open bets aren't included.
    </div>`;
}

function buildComparisonChart(capital, paperSummary) {
  if (!paperSummary || !paperSummary.history || paperSummary.history.length < 2) {
    return '<div class="empty-state">Not enough paper-trading history yet to compare.</div>';
  }
  if (!capital || capital.overall_return_pct === null || capital.overall_return_pct === undefined) {
    return '<div class="empty-state">Not enough real-account deposit history to compute a comparable return.</div>';
  }

  const paperPoints = paperSummary.history.map(
    (p) => (p.balance / paperSummary.starting_balance - 1) * 100
  );
  const w = 680;
  const h = 170;
  const pad = 30;
  const allVals = [...paperPoints, capital.overall_return_pct, 0];
  const yMin = Math.min(...allVals);
  const yMax = Math.max(...allVals);
  const xScale = (i) => pad + (i / (paperPoints.length - 1)) * (w - 2 * pad);
  const yScale = (v) => (yMax === yMin ? h / 2 : h - pad - ((v - yMin) / (yMax - yMin)) * (h - 2 * pad));

  const zeroY = yScale(0);
  const refY = yScale(capital.overall_return_pct);
  const lastPaper = paperPoints[paperPoints.length - 1];

  const chartPoints = paperSummary.history.map((p, i) => ({
    x: xScale(i),
    y: yScale(paperPoints[i]),
    value: `${paperPoints[i] >= 0 ? "+" : ""}${paperPoints[i].toFixed(1)}%`,
    label: p.label || (p.timestamp ? fmtTime(p.timestamp) : "Start"),
  }));

  const chart = buildInteractiveLineChart(chartPoints, {
    w,
    h,
    pad,
    color: lastPaper >= 0 ? "var(--green)" : "var(--red)",
    extraLines: [
      { y: zeroY.toFixed(1), dashed: true },
      { y: refY.toFixed(1), dashed: true, color: "var(--accent)", width: 1.5 },
    ],
  });

  return `
    ${chart}
    <div class="chart-axis-labels">
      <span>Paper: ${lastPaper >= 0 ? "+" : ""}${lastPaper.toFixed(1)}%</span>
      <span>You: ${capital.overall_return_pct >= 0 ? "+" : ""}${capital.overall_return_pct.toFixed(1)}%</span>
    </div>
    <div class="chart-caption">
      Return on money put in. The dashed line is your real account today; the solid line is the combined paper account over time.
    </div>`;
}

function usPositionPicks(p) {
  if (p.is_combo && p.legs.length) {
    const legs = p.legs
      .map((l) => `
        <li>
          <span class="leg-pick">${l.pick || l.team || "—"}${l.side ? ` (${l.side})` : ""}</span>
          <span class="leg-game">${l.matchup || ""}</span>
          <span class="leg-pct">${pct(l.prob)}</span>
        </li>`)
      .join("");
    return `<ul class="legs">${legs}</ul>`;
  }
  return `<div class="position-pick">${[p.subject, p.outcome].filter(Boolean).join(" · ") || "—"}</div>`;
}

// Hold or sell, by comparing what selling pays now with what holding pays on
// average. See position_calls.py.
function usPositionCall(p) {
  if (p.win_prob === null || p.win_prob === undefined || p.hold_value === null) {
    return '<div class="call"><span>No live price, so there\'s no sell call right now.</span></div>';
  }
  const hold = `$${p.hold_value.toFixed(2)}`;
  if (p.call === null) {
    return `<div class="call"><strong>Hold unless offered more than ${hold}</strong><span>That's what holding is worth on average. Compare it with Polymarket's cash-out offer after fees.</span></div>`;
  }
  return `<div class="call"><strong>${p.call === "sell" ? "Sell" : "Hold"}</strong><span>Holding is worth ${hold} on average. Selling now pays about $${p.sell_value.toFixed(2)} after the fee.</span></div>`;
}

function usPositionCard(p) {
  const title = p.is_combo ? `${p.legs.length}-leg parlay` : (p.game && p.game.title) || p.title || "Unknown matchup";
  const isLive = p.game && p.game.status === "live";
  const facts = [
    p.cost !== null && `Cost $${p.cost.toFixed(2)}`,
    p.qty !== null && `Pays $${Math.abs(p.qty).toFixed(2)}`,
    p.avg_price !== null && `Avg ${(p.avg_price * 100).toFixed(1)}¢`,
    p.realized ? `Realized ${money(p.realized)}` : null,
  ].filter(Boolean);
  return `
    <article class="position-card">
      <header>
        <div>
          <h4>${title}${isLive ? ' <span class="dot-live"></span>' : ""}</h4>
          <div class="position-facts">${facts.map((f) => `<span>${f}</span>`).join("")}</div>
        </div>
        <div class="big-stat">
          <div class="big-stat-value">${p.win_prob === null || p.win_prob === undefined ? "—" : `${(p.win_prob * 100).toFixed(1)}%`}</div>
          <div class="stat-label">Confidence</div>
        </div>
      </header>
      ${usPositionPicks(p)}
      ${usPositionCall(p)}
    </article>`;
}

function renderUsAccount(data) {
  const el = document.getElementById("us-account-body");

  if (!data.configured) {
    document.getElementById("nav-us-account").hidden = true; // no keys set
    return;
  }

  if (data.error) {
    el.innerHTML = `<div class="empty-state">${data.error}</div>`;
    return;
  }

  const balances = data.balances || [];
  const positions = data.positions || [];

  const s = data.pnl_summary;
  const usd = balances.find((b) => b.currency === "USD") || balances[0] || {};
  const dollars = (v) => `$${Number(v ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const summary = s
    ? `
      <div class="hero">
        <div class="stat-label">P/L, all time</div>
        <div class="hero-value ${s.betting_pnl >= 0 ? "pnl-pos" : "pnl-neg"}">${money(s.betting_pnl)}</div>
        <div class="hero-note">${dollars(s.deposits)} deposited · ${dollars(s.withdrawals)} withdrawn · ${dollars(s.bonuses)} in bonuses</div>
      </div>
      ${statTiles([
        [dollars(s.equity), "Account value"],
        [dollars(usd.currentBalance), "Cash"],
        [dollars(s.open_value), "Open bets, listed value"],
      ])}`
    : statTiles([[dollars(usd.currentBalance), "Cash"], [dollars(usd.buyingPower), "Buying power"]]);

  setHtml(el, `
    ${summary}
    <h2>Open positions <span class="count">${positions.length || ""}</span></h2>
    ${positions.length ? `<div class="positions-grid">${positions.map(usPositionCard).join("")}</div>` : '<div class="empty-state">No open positions.</div>'}
    <h2>Profit over time</h2>
    <div class="card">${buildProfitChart(data.profit_history)}</div>
    <h2>Compared with paper trading</h2>
    <div class="card">${buildComparisonChart(data.capital_history, latestPaperSummary)}</div>`);
}

function statTiles(tiles) {
  return `<div class="stats">${tiles
    .map(([value, label, tone]) => `<div><div class="stat-value ${tone || ""}">${value}</div><div class="stat-label">${label}</div></div>`)
    .join("")}</div>`;
}

async function refreshUsAccount() {
  try {
    const resp = await fetch("/api/us-account");
    const data = await resp.json();
    renderUsAccount(data);
  } catch (err) {
    document.getElementById("us-account-body").innerHTML =
      '<div class="empty-state">Couldn\'t reach the account API.</div>';
  }
}

function money(v) {
  const n = Number(v);
  const sign = n >= 0 ? "+" : "-";
  return `${sign}$${Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function buildStatTiles(history, portfolioValue) {
  const realized = history.length ? history[history.length - 1].cumulative_pnl : 0;
  const openValue = portfolioValue || 0;
  const tone = (v) => (v >= 0 ? "pnl-pos" : "pnl-neg");
  return statTiles([
    [money(realized + openValue), "Est. all-time P/L", tone(realized + openValue)],
    [money(realized), "Realized cash flow", tone(realized)],
    [`$${openValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, "Open positions"],
  ]);
}

function buildPnlChart(history) {
  if (!history.length) {
    return '<div class="empty-state">No trade history found for this address yet.</div>';
  }
  const w = 680;
  const h = 170;
  const pad = 30;
  const xs = history.map((p) => p.timestamp);
  const ys = history.map((p) => p.cumulative_pnl);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const yMin = Math.min(0, ...ys);
  const yMax = Math.max(0, ...ys);
  const xScale = (t) => (xMax === xMin ? pad : pad + ((t - xMin) / (xMax - xMin)) * (w - 2 * pad));
  const yScale = (v) => (yMax === yMin ? h / 2 : h - pad - ((v - yMin) / (yMax - yMin)) * (h - 2 * pad));

  const zeroY = yScale(0);
  const last = history[history.length - 1];
  const lineColor = last.cumulative_pnl >= 0 ? "var(--green)" : "var(--red)";
  const firstDate = fmtTime(history[0].date);
  const lastDate = fmtTime(last.date);

  const points = history.map((p) => ({
    x: xScale(p.timestamp),
    y: yScale(p.cumulative_pnl),
    value: money(p.cumulative_pnl),
    label: fmtTime(p.date),
  }));

  const chart = buildInteractiveLineChart(points, {
    w,
    h,
    pad,
    color: lineColor,
    extraLines: [{ y: zeroY.toFixed(1), dashed: true }],
  });

  return `
    ${chart}
    <div class="chart-axis-labels"><span>${firstDate}</span><span>${lastDate}</span></div>
    <div class="chart-caption">Realized cash flow from ${history.length.toLocaleString()} trades and redemptions. Open bets show as a dip until they settle.</div>`;
}

function buildPositionBars(positions) {
  if (!positions.length) return "";
  const maxAbs = Math.max(1, ...positions.map((p) => Math.abs(p.cashPnl)));
  const sorted = [...positions].sort((a, b) => b.cashPnl - a.cashPnl);
  const rows = sorted
    .map((p) => {
      const isPos = p.cashPnl >= 0;
      const widthPct = Math.min(100, (Math.abs(p.cashPnl) / maxAbs) * 100);
      return `
      <div class="pos-bar-row">
        <div class="pos-bar-label" title="${p.title || p.slug}">${p.title || p.slug} <span class="pos-bar-outcome">${p.outcome}</span></div>
        <div class="pos-bar-track"><div class="pos-bar-fill ${isPos ? "pos" : "neg"}" style="width:${widthPct}%"></div></div>
        <div class="pos-bar-value ${isPos ? "pnl-pos" : "pnl-neg"}">${money(p.cashPnl)}</div>
      </div>`;
    })
    .join("");
  return `<div class="pos-bars">${rows}</div>`;
}

function renderPositions(data) {
  const el = document.getElementById("positions-body");
  if (data.error) {
    el.innerHTML = `<div class="empty-state">${data.error}</div>`;
    return;
  }
  const positions = data.positions || [];
  const history = data.pnl_history || [];

  const statsHtml = buildStatTiles(history, data.portfolio_value);
  const chartHtml = `<div class="card">${buildPnlChart(history)}</div>`;

  if (!positions.length) {
    el.innerHTML = `${statsHtml}${chartHtml}<div class="empty-state">No open positions for this address.</div>`;
    return;
  }

  const barsHtml = buildPositionBars(positions);
  const rows = positions
    .map((p) => {
      const pnlClass = p.cashPnl >= 0 ? "pnl-pos" : "pnl-neg";
      return `
      <tr>
        <td>${p.title || p.slug}</td>
        <td>${p.outcome}</td>
        <td>${Number(p.size).toLocaleString()}</td>
        <td>$${Number(p.avgPrice).toFixed(3)}</td>
        <td>$${Number(p.currentValue).toFixed(2)}</td>
        <td class="${pnlClass}">${money(p.cashPnl)}</td>
      </tr>`;
    })
    .join("");

  el.innerHTML = `
    ${statsHtml}
    ${chartHtml}
    <h2>P/L by position</h2>
    ${barsHtml}
    <div class="card table-wrap"><table>
      <thead><tr><th>Market</th><th>Side</th><th>Shares</th><th>Avg price</th><th>Current value</th><th>P&L</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

async function loadPositions(address) {
  const el = document.getElementById("positions-body");
  el.innerHTML = "Loading…";
  try {
    const resp = await fetch(`/api/positions?address=${encodeURIComponent(address)}`);
    const data = await resp.json();
    renderPositions(data);
  } catch {
    el.innerHTML = '<div class="empty-state">Couldn\'t reach Polymarket right now.</div>';
  }
}

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("league-filters").addEventListener("change", refreshScan);

  const searchInput = document.getElementById("matchup-search");
  searchInput.addEventListener("input", () => {
    renderFilteredGames();
    // Results live on the Bets tab, so a search from anywhere goes there.
    if (searchInput.value.trim() && document.getElementById("tab-bets").hidden) location.hash = "bets";
  });

  document.getElementById("live-only-filter").addEventListener("change", renderFilteredGames);

  const liveToggle = document.getElementById("live-toggle");
  liveToggle.addEventListener("change", () => {
    liveOn = liveToggle.checked;
    scheduleRefresh();
  });

  const walletInput = document.getElementById("wallet-address");
  const savedAddress = localStorage.getItem(WALLET_KEY);
  if (savedAddress) {
    walletInput.value = savedAddress;
    loadPositions(savedAddress);
  }

  document.getElementById("wallet-save").addEventListener("click", () => {
    const address = walletInput.value.trim();
    if (!address) return;
    localStorage.setItem(WALLET_KEY, address);
    loadPositions(address);
  });

  window.addEventListener("hashchange", showTab);
  showTab();
  initChartInteractivity();
  refreshScan();
  refreshUsAccount();
  scheduleRefresh();
});
