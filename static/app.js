const WALLET_KEY = "pmbc_wallet_address";
const REFRESH_MS = 30000;
let liveOn = true;
let refreshTimer = null;
let latestGames = [];
let latestPaperSummary = null;

// Connor's explicit ask: NBA/NFL/CFB are the leagues he actually bets, so
// they get their own quick-scan board near the top of the page in addition
// to showing in the full Games grid below.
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

  // Always-on marker + label at the most recent point, so the current
  // value reads at a glance without needing to hover — Connor's explicit
  // ask. Labeled above the dot by default, flipped below when the point
  // sits too close to the top edge to fit a label above it.
  const latest = points[points.length - 1];
  const labelAbove = latest.y - pad > 16;
  const labelY = (labelAbove ? latest.y - 12 : latest.y + 20).toFixed(1);
  const latestMarker = `
    <circle cx="${latest.x.toFixed(1)}" cy="${latest.y.toFixed(1)}" r="4.5" fill="${color}" stroke="var(--surface)" stroke-width="2" vector-effect="non-scaling-stroke" />
    <text x="${latest.x.toFixed(1)}" y="${labelY}" text-anchor="end" class="chart-latest-label" fill="${color}">${latest.value}</text>`;

  return `
    <div class="chart-wrap">
      <svg viewBox="0 0 ${w} ${h}" class="pnl-chart interactive-chart" preserveAspectRatio="none" data-points='${pointsData}'>
        <defs>
          <linearGradient id="${chartId}-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${color}" stop-opacity="0.28" />
            <stop offset="100%" stop-color="${color}" stop-opacity="0" />
          </linearGradient>
        </defs>
        ${gridLines}
        ${extraLines}
        <path d="${areaPath}" fill="url(#${chartId}-fill)" stroke="none" />
        <path d="${linePath}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke" />
        ${latestMarker}
        <line class="chart-crosshair" x1="0" y1="${pad}" x2="0" y2="${h - pad}" visibility="hidden" vector-effect="non-scaling-stroke" />
        <circle class="chart-hover-dot" r="4" fill="${color}" visibility="hidden" vector-effect="non-scaling-stroke" />
      </svg>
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

function setSectionVisible(panelId, navId, visible) {
  const panel = document.getElementById(panelId);
  if (panel) panel.hidden = !visible;
  const navLink = document.getElementById(navId);
  if (navLink) navLink.hidden = !visible;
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

function renderOppList(elId, rows, metricFn) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = '<div class="empty-state">Nothing right now — checked every tracked game.</div>';
    return;
  }
  el.innerHTML = rows.map((r) => metricFn(r)).join("");
}

function arbCard(r) {
  return `
    <div class="opp-card">
      <div>
        <div class="matchup">${r.title}</div>
        <div class="sub">${r.league.toUpperCase()} · ${fmtTime(r.game_start)} · buy all outcomes for $${r.arbitrage.cost_to_buy_all_outcomes.toFixed(3)}, payout $1.00</div>
      </div>
      <div class="metric good">+${r.arbitrage.roi_pct.toFixed(2)}%</div>
      <a class="open-btn" href="${r.polymarket_url}" target="_blank" rel="noopener">Open →</a>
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
      <a class="open-btn" href="${r.polymarket_url}" target="_blank" rel="noopener">Open →</a>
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

function underdogCard(r) {
  const s = r.underdog_bet;
  const basisTag = s.basis === "live" ? "LIVE" : "PRE-GAME";
  const when = s.basis === "live" && r.live_score
    ? `${r.live_score.away}-${r.live_score.home} (${r.live_score.detail})`
    : fmtTime(r.game_start);
  return `
    <div class="opp-card">
      <div>
        <div class="matchup">${r.title} <span class="basis-tag ${s.basis}">${basisTag}</span></div>
        <div class="sub">${r.league.toUpperCase()} · ${when} · ${s.outcome} trading at ${pct(s.market_price)} on Polymarket</div>
        ${stakeAndPositionNote(r, s)}
      </div>
      <div class="confidence-block">
        <div class="confidence-pct">${pct(s.confidence)}</div>
        <div class="confidence-label">model confidence</div>
      </div>
      <div class="metric good">${s.payout_multiplier ? s.payout_multiplier.toFixed(2) + "x" : "—"}</div>
      <a class="open-btn" href="${r.polymarket_url}" target="_blank" rel="noopener">Open →</a>
    </div>`;
}

function lockCard(r) {
  const l = r.lock;
  const basisTag = l.basis === "live" ? "LIVE" : "PRE-GAME";
  const when = l.basis === "live" && r.live_score
    ? `${r.live_score.away}-${r.live_score.home} (${r.live_score.detail})`
    : fmtTime(r.game_start);
  return `
    <div class="opp-card">
      <div>
        <div class="matchup">${r.title} <span class="basis-tag ${l.basis}">${basisTag}</span></div>
        <div class="sub">${r.league.toUpperCase()} · ${when} · ${l.outcome} priced ${pct(l.market_price)} on Polymarket</div>
        ${stakeAndPositionNote(r, l)}
      </div>
      <div class="confidence-block">
        <div class="confidence-pct">${pct(l.confidence)}</div>
        <div class="confidence-label">model confidence</div>
      </div>
      <div class="metric good">${l.payout_multiplier.toFixed(2)}x</div>
      <a class="open-btn" href="${r.polymarket_url}" target="_blank" rel="noopener">Open →</a>
    </div>`;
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
  const lineColor = vals[vals.length - 1] >= 0.5 ? "#2ee6a6" : "#ff5c72";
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
      const scoreTag = p.scoring_play ? '<span class="basis-tag live">SCORE</span>' : "";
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
        <div class="matchup">${r.title} <span class="basis-tag live">LIVE</span></div>
        <div class="sub">${r.league.toUpperCase()} · ${r.live_score ? `${r.live_score.away}-${r.live_score.home} (${r.live_score.detail})` : ""}${sideLabel ? ` · tracking ${sideLabel}` : " · couldn't confirm which side your position is on — showing home team's win probability instead"}</div>
        ${buildTrackerSpark(timeline, !!sideLabel)}
        <div class="play-feed">${plays}</div>
      </div>
      <div class="confidence-block">
        <div class="confidence-pct">${pct(currentPct)}</div>
        <div class="confidence-label">${sideLabel ? "your side" : "home team"} win prob.</div>
      </div>
    </div>`;
}

function trackerCardScoreBased(r, t) {
  const sideLabel = t.matched_side === "home" ? t.home_team : t.matched_side === "away" ? t.away_team : null;
  return `
    <div class="opp-card tracker-card">
      <div>
        <div class="matchup">${r.title} <span class="basis-tag live">LIVE</span></div>
        <div class="sub">${r.league.toUpperCase()} · ${r.live_score ? `${r.live_score.away}-${r.live_score.home} (${t.live_detail || r.live_score.detail})` : ""}${sideLabel ? ` · tracking ${sideLabel}` : " · couldn't confirm which side your position is on — showing home team's win probability instead"}</div>
        <div class="sub muted">No per-play feed for ${r.league.toUpperCase()} — this updates with the score, same as the rest of the app, not with every play.</div>
      </div>
      <div class="confidence-block">
        <div class="confidence-pct">${pct(t.current_your_pct)}</div>
        <div class="confidence-label">${sideLabel ? "your side" : "home team"} win prob.</div>
      </div>
    </div>`;
}

function trackerCard(r) {
  const t = r.position_tracker;
  return t.basis === "per_play" ? trackerCardPerPlay(r, t) : trackerCardScoreBased(r, t);
}

function propCard(r) {
  const p = r.prop_bet;
  const label = p.team ? `${p.team} total` : "Game total";
  return `
    <div class="opp-card">
      <div>
        <div class="matchup">${r.title}</div>
        <div class="sub">${r.league.toUpperCase()} · ${fmtTime(r.game_start)} · ${label}: ${p.side} ${p.line} trading at ${pct(p.market_price)} on Polymarket</div>
        <div class="sub">Model projects ${p.projected} points${p.team ? "" : " total"} → ${pct(p.model_prob)} probability of ${p.side.toLowerCase()}</div>
      </div>
      <div class="confidence-block">
        <div class="confidence-pct">${pct(p.model_prob)}</div>
        <div class="confidence-label">model probability</div>
      </div>
      <div class="metric good">+${(p.edge * 100).toFixed(1)}pt</div>
      <a class="open-btn" href="${r.polymarket_url}" target="_blank" rel="noopener">Open →</a>
    </div>`;
}

function statsRow(label, home, away, fmt) {
  if (home === undefined && away === undefined) return "";
  return `<tr><th>${label}</th><td>${fmt(away)}</td><td>${fmt(home)}</td></tr>`;
}

function buildDetailsPanel(row, awayOut, homeOut) {
  const ap = awayOut.profile;
  const hp = homeOut.profile;
  if (!ap || !hp) {
    const reason =
      row.model_basis === "basic"
        ? "season record only (no detailed stats available for this league)"
        : row.model_basis === "insufficient_data"
        ? "not enough season data yet (both teams have no games played — too early in the season to model)"
        : "unavailable";
    return `<div>Model confidence: ${reason}.</div>`;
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
    <div style="margin-top:6px">Model confidence blends season record (50%), home/road split (30%) and last-10 form (20%) via the log5 method, then averages with a scoring-margin estimate. ${row.status === "live" ? "Live estimate reweights toward the current score as the game progresses — a heuristic, not a trained in-game model." : ""}</div>`;
}

function teamPctRow(outcome, pillPct, pillKind) {
  const logo = outcome.logo
    ? `<img class="team-logo" src="${outcome.logo}" alt="">`
    : `<span class="team-logo team-logo-empty"></span>`;
  const mkt = outcome.best_ask !== null && outcome.best_ask !== undefined
    ? `<span class="team-mkt">mkt ${pct(outcome.best_ask)}</span>`
    : "";
  const pill = pillPct !== null && pillPct !== undefined
    ? `<span class="pct-pill ${pillKind}">${pct(pillPct)}</span>`
    : `<span class="pct-pill pct-pill-empty">—</span>`;
  return `
    <div class="team-pct-row">
      <div class="team-info">
        ${logo}
        <span class="team-name">${outcome.name}</span>
        ${mkt}
      </div>
      ${pill}
    </div>`;
}

function renderGameCard(row, template) {
  const node = template.content.cloneNode(true);
  const card = node.querySelector(".game-card");

  const away = row.outcomes.find((o) => o.home_away === "away") || row.outcomes[0];
  const home = row.outcomes.find((o) => o.home_away === "home") || row.outcomes[1];

  node.querySelector(".league-badge").textContent = row.league.toUpperCase();

  const statusEl = node.querySelector(".status-badge");
  if (row.status === "live") {
    statusEl.classList.add("is-live");
    const score = row.live_score ? ` ${row.live_score.away}-${row.live_score.home} · ${row.live_score.detail}` : "";
    statusEl.innerHTML = `<span class="dot-live"></span> LIVE${score}`;
  } else {
    statusEl.textContent = fmtTime(row.game_start);
  }

  const isLive = row.status === "live" && (away.live_prob !== undefined || home.live_prob !== undefined);
  const pillKind = isLive ? "pct-pill-live" : "pct-pill-model";
  const awayPct = isLive ? away.live_prob : away.model_prob;
  const homePct = isLive ? home.live_prob : home.model_prob;

  const rowsEl = node.querySelector(".team-pct-rows");
  rowsEl.innerHTML = teamPctRow(away, awayPct, pillKind) + teamPctRow(home, homePct, pillKind);

  const legendEl = node.querySelector(".pct-legend");
  legendEl.innerHTML = isLive ? "Live model estimate" : "Model confidence";

  const badgesEl = node.querySelector(".card-badges");
  const badges = [];
  if (row.arbitrage) badges.push(`<span class="badge arb">+${row.arbitrage.roi_pct.toFixed(1)}% arb</span>`);
  if (row.value_bets && row.value_bets.length) badges.push(`<span class="badge value">sportsbook value</span>`);
  if (row.underdog_bet) badges.push(`<span class="badge underdog">${pct(row.underdog_bet.confidence)} underdog</span>`);
  if (row.lock) badges.push(`<span class="badge lock">${row.lock.payout_multiplier.toFixed(2)}x lock</span>`);
  badgesEl.innerHTML = badges.join("");

  const toggle = node.querySelector(".details-toggle");
  const detailsPanel = node.querySelector(".details-panel");
  toggle.addEventListener("click", () => {
    const hidden = detailsPanel.hasAttribute("hidden");
    if (hidden) {
      detailsPanel.innerHTML = buildDetailsPanel(row, away, home);
      detailsPanel.removeAttribute("hidden");
      toggle.textContent = "Why? ▴";
    } else {
      detailsPanel.setAttribute("hidden", "");
      toggle.textContent = "Why? ▾";
    }
  });

  const link = node.querySelector(".open-link");
  link.href = row.polymarket_url;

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

function renderFilteredGames() {
  const grid = document.getElementById("games-grid");
  const template = document.getElementById("game-card-template");
  const searchInput = document.getElementById("matchup-search");
  const query = searchInput ? searchInput.value.trim() : "";
  const liveOnlyEl = document.getElementById("live-only-filter");
  const liveOnly = liveOnlyEl ? liveOnlyEl.checked : false;

  const filtered = latestGames.filter(
    (row) => matchesSearch(row, query) && (!liveOnly || row.status === "live")
  );

  const filtersActive = query || liveOnly;
  document.getElementById("game-count").textContent = filtersActive
    ? `(${filtered.length} of ${latestGames.length})`
    : `(${latestGames.length})`;

  grid.innerHTML = "";
  if (filtersActive && !filtered.length) {
    const reason = query ? `matching "${query}"` : "";
    const liveReason = liveOnly ? (reason ? " that are live right now" : "live right now") : "";
    grid.innerHTML = `<div class="empty-state">No games ${reason}${liveReason}.</div>`;
    return;
  }
  filtered.forEach((row) => grid.appendChild(renderGameCard(row, template)));
}

function renderPriorityGames(games) {
  const panel = document.getElementById("priority-panel");
  const navLink = document.getElementById("nav-priority");
  const priorityGames = games.filter((row) => PRIORITY_LEAGUES.has(row.league));

  const visible = priorityGames.length > 0;
  if (panel) panel.hidden = !visible;
  if (navLink) navLink.hidden = !visible;
  if (!visible) return;

  const grid = document.getElementById("priority-grid");
  const template = document.getElementById("game-card-template");
  grid.innerHTML = "";
  priorityGames.forEach((row) => grid.appendChild(renderGameCard(row, template)));
}

// ---------- Parlay builder ----------
// Connor's explicit ask: a 5- and 10-leg parlay "that may hit", pulling in
// everything available. Polymarket doesn't list individual player-prop
// markets at all (checked directly against the live order book while
// building the NFL totals feature — every NFL market beyond moneyline is a
// team/game-level total, not a player stat), so "everything" here means
// every real signal this app actually produces: underdog/lock moneylines
// plus NFL game/team totals — not a fabricated player-stat leg that has no
// real market behind it.

function collectParlayLegs(games) {
  const legs = [];
  for (const row of games) {
    const candidates = [];
    if (row.underdog_bet) {
      const s = row.underdog_bet;
      candidates.push({
        confidence: s.confidence,
        price: s.market_price,
        multiplier: s.payout_multiplier,
        pickLabel: `${s.outcome} ML (underdog)`,
        row,
      });
    }
    if (row.lock) {
      const s = row.lock;
      candidates.push({
        confidence: s.confidence,
        price: s.market_price,
        multiplier: s.payout_multiplier,
        pickLabel: `${s.outcome} ML (lock)`,
        row,
      });
    }
    if (row.prop_bet) {
      const p = row.prop_bet;
      candidates.push({
        confidence: p.model_prob,
        price: p.market_price,
        multiplier: p.market_price > 0 ? 1 / p.market_price : null,
        pickLabel: `${p.team || "Game"} total ${p.side} ${p.line}`,
        row,
      });
    }
    if (!candidates.length) continue;
    // One leg per game, whichever signal is strongest here — keeps every
    // leg in the parlay tied to a different game, so the combined
    // probability below (a straight product) isn't silently overstated by
    // two correlated markets on the same outcome.
    candidates.sort((a, b) => b.confidence - a.confidence);
    legs.push(candidates[0]);
  }
  legs.sort((a, b) => b.confidence - a.confidence);
  return legs;
}

function parlayLegCard(leg) {
  const r = leg.row;
  return `
    <div class="opp-card">
      <div>
        <div class="matchup">${r.title}</div>
        <div class="sub">${r.league.toUpperCase()} · ${fmtTime(r.game_start)} · ${leg.pickLabel} @ ${pct(leg.price)}</div>
      </div>
      <div class="confidence-block">
        <div class="confidence-pct">${pct(leg.confidence)}</div>
        <div class="confidence-label">model confidence</div>
      </div>
      <div class="metric good">${leg.multiplier ? leg.multiplier.toFixed(2) + "x" : "—"}</div>
      <a class="open-btn" href="${r.polymarket_url}" target="_blank" rel="noopener">Open →</a>
    </div>`;
}

function buildParlayBlock(legs, legCount, stake) {
  const chosen = legs.slice(0, legCount);
  if (chosen.length < legCount) {
    return `<div class="empty-state">Only ${chosen.length} independent game${chosen.length === 1 ? "" : "s"} with a real signal right now — not enough for a ${legCount}-leg parlay yet.</div>`;
  }
  const combinedProb = chosen.reduce((p, l) => p * l.confidence, 1);
  const combinedMultiplier = chosen.reduce(
    (p, l) => p * (l.multiplier || (l.price > 0 ? 1 / l.price : 1)),
    1
  );
  const payout = stake * combinedMultiplier;
  return `
    <div class="parlay-summary">
      <div class="parlay-summary-metric">
        <div class="confidence-pct">${pct(combinedProb)}</div>
        <div class="confidence-label">chance all ${legCount} hit</div>
      </div>
      <div class="parlay-summary-metric">
        <div class="confidence-pct">${combinedMultiplier.toFixed(1)}x</div>
        <div class="confidence-label">combined payout</div>
      </div>
      <div class="parlay-summary-metric">
        <div class="confidence-pct">$${payout.toFixed(2)}</div>
        <div class="confidence-label">on a $${stake.toFixed(0)} stake</div>
      </div>
    </div>
    <div class="opp-list">${chosen.map(parlayLegCard).join("")}</div>`;
}

function renderParlays(games) {
  const panel = document.getElementById("parlay-panel");
  const navLink = document.getElementById("nav-parlay");
  const legs = collectParlayLegs(games);

  const visible = legs.length > 0;
  if (panel) panel.hidden = !visible;
  if (navLink) navLink.hidden = !visible;
  if (!visible) return;

  const body = document.getElementById("parlay-body");
  const stake = 5;
  body.innerHTML = `
    <h3 class="parlay-heading">5-leg <span class="hint">top 5 picks across today's games</span></h3>
    ${buildParlayBlock(legs, 5, stake)}
    <h3 class="parlay-heading">10-leg <span class="hint">top 10 picks across today's games</span></h3>
    ${buildParlayBlock(legs, 10, stake)}`;
}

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
  const lineColor = last.balance >= history[0].balance ? "#2ee6a6" : "#ff5c72";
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
    <div class="chart-axis-labels"><span>Start · $${history[0].balance.toFixed(2)}</span><span>${lastSettled ? fmtTime(lastSettled.timestamp) : ""}</span></div>
    <div class="chart-caption">Balance after each settled bet (dashed line = starting $100). ${history.length - 1} settled so far — hover the chart for exact values.</div>`;
}

function buildCalibrationTable(calibration) {
  if (!calibration.length) {
    return '<div class="empty-state">Not enough settled bets yet to check calibration.</div>';
  }
  const rows = calibration
    .map((c) => {
      const diff = c.actual_win_rate - c.avg_predicted_confidence;
      const diffClass = Math.abs(diff) <= 0.1 ? "calib-good" : "calib-bad";
      return `
      <tr>
        <td>${c.range}</td>
        <td>${pct(c.avg_predicted_confidence)}</td>
        <td><span class="calib-bar-track"><span class="calib-bar-fill" style="width:${c.actual_win_rate * 100}%"></span></span>${pct(c.actual_win_rate)}</td>
        <td class="${diffClass}">${diff >= 0 ? "+" : ""}${(diff * 100).toFixed(1)}pt</td>
        <td>${c.count}</td>
      </tr>`;
    })
    .join("");
  return `
    <table class="calibration-table">
      <thead><tr><th>Confidence range</th><th>Model predicted</th><th>Actually won</th><th>Diff</th><th># bets</th></tr></thead>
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
        <td><span class="bet-status ${statusClass}">${statusLabel}</span></td>
      </tr>`;
    })
    .join("");
  return `
    <table class="calibration-table">
      <thead><tr><th>Bet type</th><th>Win rate</th><th>ROI</th><th>P/L</th><th># settled</th><th>Status</th></tr></thead>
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
        <td><span class="bet-status ${b.status}">${b.status}</span></td>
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
  const rows = strategies
    .map((s) => {
      const roiClass = s.roi_pct > 0 ? "pnl-pos" : s.roi_pct < 0 ? "pnl-neg" : "";
      const isCombined = s.strategy_id === "combined";
      return `
      <tr${isCombined ? ' class="strategy-row-combined"' : ""}>
        <td>${s.label}</td>
        <td>$${s.balance.toFixed(2)}</td>
        <td class="${roiClass}">${s.roi_pct === null ? "—" : (s.roi_pct >= 0 ? "+" : "") + s.roi_pct.toFixed(1) + "%"}</td>
        <td>${s.win_rate === null ? "—" : pct(s.win_rate)}</td>
        <td>${s.settled_count}</td>
        <td>${s.pending_count}</td>
      </tr>`;
    })
    .join("");
  return `
    <h3 class="sub-heading">Account comparison <span class="hint">(three accounts run side by side against the same signals — the only honest way to tell which actually works is real settled bets accumulating over weeks, not a quick tuning pass)</span></h3>
    <div class="empty-state strategy-caveat">ROI reflects settled bets only — placing a new bet never moves it, only a bet actually winning or losing does. Balance still drops once a stake is committed (that cash is tied up until the game resolves), so balance and ROI can disagree while bets are pending; that's expected, not a bug. Judge an account by its win rate and settled count, not ROI, until settled_count is well into the tens.</div>
    <table class="calibration-table">
      <thead><tr><th>Account</th><th>Balance</th><th>ROI</th><th>Win rate</th><th># settled</th><th># pending</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildAccountCard(strategyId, label, data) {
  const total = data.total_pnl;
  const stats = `
    <div class="stat-tiles">
      <div class="stat-tile"><div class="stat-value ${data.balance >= data.starting_balance ? "pnl-pos" : "pnl-neg"}">$${data.balance.toFixed(2)}</div><div class="stat-label">Current balance</div></div>
      <div class="stat-tile"><div class="stat-value ${total >= 0 ? "pnl-pos" : "pnl-neg"}">${money(total)}</div><div class="stat-label">Realized P/L</div></div>
      <div class="stat-tile"><div class="stat-value">${data.win_rate === null ? "—" : pct(data.win_rate)}</div><div class="stat-label">Win rate (${data.settled_count} settled)</div></div>
      <div class="stat-tile"><div class="stat-value">${data.pending_count}</div><div class="stat-label">Pending bets</div></div>
    </div>`;
  return `
    <div class="account-card" id="account-card-${strategyId}">
      <h3 class="sub-heading account-card-title">${label}</h3>
      ${stats}
      <div class="pnl-chart-wrap">${buildBalanceChart(data.history)}</div>
      <h4 class="sub-heading">Calibration — predicted confidence vs. actual win rate</h4>
      ${buildCalibrationTable(data.calibration)}
      <h4 class="sub-heading">Bet type performance <span class="hint">(paused after 10+ settled bets net-losing — frees that stake for bet types that are actually working)</span></h4>
      ${buildSegmentTable(data.segment_performance || [])}
      <h4 class="sub-heading">Bet history</h4>
      ${buildBetHistory(data.bets)}
    </div>`;
}

const ACCOUNT_ORDER = [
  ["underdogs", "Underdogs only"],
  ["locks", "Locks only"],
  ["combined", "Combined — learns from losses"],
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
    el.innerHTML = `
      ${buildStrategyComparisonTable(data.strategy_comparison)}
      ${cards}`;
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

    renderOppList("arb-list", data.arbitrage_opportunities || [], arbCard);
    if (data.odds_configured) renderOppList("value-list", data.value_opportunities || [], valueCard);

    const tracked = (data.games || []).filter((g) => g.position_tracker);
    setSectionVisible("tracker-panel", "nav-tracker", tracked.length > 0);
    if (tracked.length) renderOppList("tracker-list", tracked, trackerCard);

    const underdogs = data.underdog_opportunities || [];
    setSectionVisible("underdog-panel", "nav-underdog", underdogs.length > 0);
    if (underdogs.length) renderOppList("underdog-list", underdogs, underdogCard);

    const locks = data.lock_opportunities || [];
    setSectionVisible("lock-panel", "nav-lock", locks.length > 0);
    if (locks.length) renderOppList("lock-list", locks, lockCard);

    const props = data.prop_opportunities || [];
    setSectionVisible("prop-panel", "nav-prop", props.length > 0);
    if (props.length) renderOppList("prop-list", props, propCard);

    latestGames = sortByGameStart(data.games || []);
    renderFilteredGames();
    renderPriorityGames(latestGames);
    renderParlays(latestGames);

    document.getElementById("last-updated").textContent = data.scan_computed_at
      ? `data as of ${fmtTime(data.scan_computed_at)} (updated every 5 min)`
      : `updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    document.getElementById("last-updated").textContent = "update failed, retrying…";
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
  const lineColor = last.cumulative_profit >= 0 ? "#2ee6a6" : "#ff5c72";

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
      Cumulative profit across ${n.toLocaleString()} closing events, counting both bets you sold early and
      bets that settled, after fees:
      <strong class="${last.cumulative_profit >= 0 ? "pnl-pos" : "pnl-neg"}">${money(last.cumulative_profit)}</strong>.
      Open bets aren't in this line. Hover the chart for each one.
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
    color: lastPaper >= 0 ? "#2ee6a6" : "#ff5c72",
    extraLines: [
      { y: zeroY.toFixed(1), dashed: true },
      { y: refY.toFixed(1), dashed: true, color: "#a78bfa", width: 1.5 },
    ],
  });

  return `
    ${chart}
    <div class="chart-axis-labels">
      <span>Paper trading (combined account): ${lastPaper >= 0 ? "+" : ""}${lastPaper.toFixed(1)}%</span>
      <span>Your real account: ${capital.overall_return_pct >= 0 ? "+" : ""}${capital.overall_return_pct}% (dashed)</span>
    </div>
    <div class="chart-caption">
      Both shown as % return on capital so they're comparable despite very different bankroll sizes
      ($100 simulated vs. $${capital.total_net_capital.toFixed(2)} real net deposits). The dashed
      purple line is your real account's overall return as of today (cash plus open bets vs. net deposits
      and bonuses) — a single number, not a day-by-day curve, since there's no reliable historical
      balance snapshot to plot it against at past points in time. Hover the chart for each settled
      paper bet.
    </div>`;
}

function usPositionWhatCard(p) {
  if (p.is_combo && p.legs.length) {
    const legRows = p.legs
      .map((l) => `<li><strong>${l.pick || l.team || "—"}</strong>${l.side ? ` <span class="hint">(${l.side})</span>` : ""}${l.matchup ? ` <span class="hint">${l.matchup}</span>` : ""} ${pct(l.prob)}</li>`)
      .join("");
    const chance = p.combo_prob === null || p.combo_prob === undefined
      ? ""
      : `<div class="us-position-what">${(p.combo_prob * 100).toFixed(1)}% chance all ${p.legs.length} hit <span class="hint">at current market prices</span></div>`;
    return `${chance}<ul class="us-position-legs">${legRows}</ul>`;
  }
  const what = p.subject ? `${p.subject} — ${p.outcome || "—"}` : p.outcome || "—";
  return `<div class="us-position-what">${what}</div>`;
}

function usPositionCard(p) {
  const title = (p.game && p.game.title) || p.title || "Unknown matchup";
  const isLive = p.game && p.game.status === "live";
  const qtyStr = p.qty === null || p.qty === undefined ? "—" : p.qty.toLocaleString(undefined, { maximumFractionDigits: 2 });
  const avgStr = p.avg_price === null || p.avg_price === undefined ? "—" : "$" + p.avg_price.toFixed(3);
  const costStr = p.cost === null || p.cost === undefined ? "—" : "$" + p.cost.toFixed(2);
  const realizedStr =
    p.realized !== null && p.realized !== undefined && p.realized !== 0
      ? `<span class="${p.realized > 0 ? "pnl-pos" : "pnl-neg"}">realized ${money(p.realized)}</span>`
      : "";

  let confidenceHtml = "";
  const outcomes = p.game && p.game.outcomes;
  if (outcomes && outcomes.length === 2) {
    const kind = outcomes[0].basis === "live" ? "pct-pill-live" : "pct-pill-model";
    confidenceHtml = `
      <div class="us-position-confidence">
        <div class="hint">Model's game-winner view${outcomes[0].basis === "live" ? " (live)" : ""} — not a read on this specific bet</div>
        <div class="team-pct-rows">${outcomes.map((o) => teamPctRow(o, o.confidence, kind)).join("")}</div>
      </div>`;
  }

  return `
    <div class="us-position-card">
      <div class="us-position-header">
        <span class="us-position-title">${title}</span>
        ${isLive ? '<span class="status-badge is-live"><span class="dot-live"></span> LIVE</span>' : ""}
      </div>
      ${usPositionWhatCard(p)}
      <div class="us-position-stats">
        <span>${qtyStr} shares</span>
        <span>avg ${avgStr}</span>
        <span>cost ${costStr}</span>
        ${p.value === null || p.value === undefined ? "" : `<span>worth now $${p.value.toFixed(2)}</span>`}
        ${realizedStr}
      </div>
      ${confidenceHtml}
      ${p.game ? `<a class="open-link" href="${p.game.polymarket_url}" target="_blank" rel="noopener">View matchup →</a>` : ""}
    </div>`;
}

function renderUsAccount(data) {
  const el = document.getElementById("us-account-body");

  if (!data.configured) {
    setSectionVisible("us-account-panel", "nav-us-account", false); // no keys set — don't show an empty/broken section
    return;
  }
  setSectionVisible("us-account-panel", "nav-us-account", true);

  if (data.error) {
    el.innerHTML = `<div class="empty-state">${data.error}</div>`;
    return;
  }

  const balances = data.balances || [];
  const positions = data.positions || [];

  const balanceTiles = balances
    .map(
      (b) => `
      <div class="stat-tile">
        <div class="stat-value">$${Number(b.currentBalance ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}</div>
        <div class="stat-label">${b.currency || "Balance"}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-value">$${Number(b.buyingPower ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}</div>
        <div class="stat-label">Buying power</div>
      </div>`
    )
    .join("");

  const positionsHtml = positions.length
    ? `<div class="us-positions-grid">${positions.map(usPositionCard).join("")}</div>`
    : '<div class="empty-state">No open positions.</div>';

  const s = data.pnl_summary;
  const pnlTile = (value, label) => `
      <div class="stat-tile">
        <div class="stat-value ${value >= 0 ? "pnl-pos" : "pnl-neg"}">${money(value)}</div>
        <div class="stat-label">${label}</div>
      </div>`;
  const pnlHtml = s
    ? `<div class="stat-tiles">
        ${pnlTile(s.betting_pnl, "Betting P/L, all time")}
        ${pnlTile(s.own_money_pnl, "Vs. your own money")}
        <div class="stat-tile"><div class="stat-value">$${s.open_value.toFixed(2)}</div><div class="stat-label">Open bets, value now</div></div>
      </div>
      <div class="chart-caption">Account value $${s.equity.toFixed(2)} (cash + open bets) against $${s.deposits.toFixed(2)} deposited, $${s.withdrawals.toFixed(2)} withdrawn and $${s.bonuses.toFixed(2)} in bonuses. Betting P/L doesn't count bonuses as winnings; "vs. your own money" does.</div>`
    : "";

  el.innerHTML = `
    <div class="stat-tiles">${balanceTiles}</div>
    ${pnlHtml}
    <h3 class="sub-heading">Open positions</h3>
    ${positionsHtml}
    <h3 class="sub-heading">Profit over time</h3>
    <div class="pnl-chart-wrap">${buildProfitChart(data.profit_history)}</div>
    <h3 class="sub-heading">Real account vs. paper trading — % return comparison</h3>
    <div class="pnl-chart-wrap">${buildComparisonChart(data.capital_history, latestPaperSummary)}</div>`;
}

async function refreshUsAccount() {
  try {
    const resp = await fetch("/api/us-account");
    const data = await resp.json();
    renderUsAccount(data);
  } catch (err) {
    setSectionVisible("us-account-panel", "nav-us-account", true);
    document.getElementById("us-account-body").innerHTML =
      '<div class="empty-state">Couldn\'t reach the account API.</div>';
  }
}

function money(v) {
  const n = Number(v);
  const sign = n >= 0 ? "+" : "-";
  return `${sign}$${Math.abs(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

function buildStatTiles(history, portfolioValue) {
  const realized = history.length ? history[history.length - 1].cumulative_pnl : 0;
  const openValue = portfolioValue || 0;
  const total = realized + openValue;
  const tile = (value, label, signed) => `
    <div class="stat-tile">
      <div class="stat-value ${signed ? (value >= 0 ? "pnl-pos" : "pnl-neg") : ""}">${signed ? money(value) : `$${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}`}</div>
      <div class="stat-label">${label}</div>
    </div>`;
  return `
    <div class="stat-tiles">
      ${tile(total, "Est. all-time P/L", true)}
      ${tile(realized, "Realized cash flow", true)}
      ${tile(openValue, "Open positions value", false)}
    </div>`;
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
  const lineColor = last.cumulative_pnl >= 0 ? "#2ee6a6" : "#ff5c72";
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
    <div class="chart-caption">Cumulative realized cash flow from ${history.length.toLocaleString()} trades/redemptions. Open (unresolved) bets show as a temporary dip until they settle — see "Open positions value" above for what's still in play. Hover the chart for exact values.</div>`;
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
  const chartHtml = `<div class="pnl-chart-wrap">${buildPnlChart(history)}</div>`;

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
    <h3 class="sub-heading">P/L by position</h3>
    ${barsHtml}
    <table>
      <thead><tr><th>Market</th><th>Side</th><th>Shares</th><th>Avg price</th><th>Current value</th><th>P&L</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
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
  searchInput.addEventListener("input", renderFilteredGames);
  searchInput.addEventListener("focus", () => {
    // jump to the results so typing from the header isn't searching blind
    document.getElementById("games-panel").scrollIntoView({ behavior: "smooth", block: "start" });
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

  initChartInteractivity();
  refreshScan();
  refreshUsAccount();
  scheduleRefresh();
});
