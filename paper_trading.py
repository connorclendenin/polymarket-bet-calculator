"""Automated paper-trading tracker: three independent simulated $100
bankrolls, each running a clearly different, pre-registered strategy (see
STRATEGIES) against this app's own signals, settling each bet against the
real game outcome on Polymarket. No real money, no real orders; this never
touches Polymarket beyond reading public market data.

The three accounts, Connor's own explicit design:
- `underdogs` — only "Smart underdog" signals, flat stake.
- `locks` — only "Lock" signals: a pregame bet sizes the same adaptive way
  as `combined` (below), but a live dip-buy entry is always a flat $5
  (_locks_stake) — a more conservative, opportunistic bet kept separate
  from the pregame "base bet."
- `combined` — both signal types, stake sizing *learns from this account's
  own settled history*: a (signal_type, league) segment that's been
  profitable gets a bigger stake next time, one that's been losing gets a
  smaller one, well before a real loser gets fully paused (see
  _segment_performance / _adaptive_stake — scales off each segment's own
  realized ROI, not win rate, since breakeven win rate isn't 50% for every
  bet type). This is the account that's actually supposed to refine its
  own bet choices over time, not just report calibration after the fact.

A handful of (signal_type, league) segments are retired outright —
RETIRED_SEGMENTS — when a result is extreme enough to act on before
MIN_SEGMENT_SAMPLES's normal auto-pause would catch it.

Why three separate accounts instead of one: with only a handful of settled
bets, no amount of after-the-fact tuning of ONE strategy's thresholds can
honestly tell you it's "found" a winner — that's just fitting noise. Running
clearly different rule sets side by side against the exact same signal
stream and letting real settled outcomes accumulate under each, over weeks,
is the only honest way to find out which approach — and whether adapting at
all — actually holds up.
"""

import uuid
from collections import Counter
from datetime import datetime, timedelta, timezone

import confidence
import fairvalue
import polymarket
import rankings
import store

STARTING_BALANCE = 100.0
# Stamped on every bet. Pausing and stake sizing only learn from bets made by
# the current model, so the old stats model's losses don't judge this one.
MODEL_VERSION = "market-v1"
FLAT_STAKE = 5.0  # same stake every bet, so calibration isn't confounded by sizing
MIN_BALANCE_TO_BET = 1.0

# Connor's explicit ask: he trades basketball, NFL, and CFB predominantly,
# so paper trading (all strategies) should only ever place NEW bets in these
# leagues — not the whole app, which still scans/shows every league on the
# main dashboard. "Basketball" covers both NBA and CBB. Scoping is applied
# by filtering the already-scanned rows before signals are derived from
# them, not by re-scanning — cheap, no extra API calls. Existing pending
# bets already placed in other leagues (MLB/NHL) aren't cancelled — they
# still settle normally; this only gates new placements.
PAPER_TRADING_LEAGUES = {"nfl", "nba", "cbb", "cfb"}


def _restrict_to_paper_trading_leagues(rows):
    return [r for r in rows if r["league"] in PAPER_TRADING_LEAGUES]


# Segments retired outright — Connor's explicit go-ahead, below the normal
# MIN_SEGMENT_SAMPLES auto-pause threshold because the result was extreme
# enough to act on early: CFB underdog bets went 0-for-9 (-$45, `underdogs`)
# and 0-for-8 (-$37, `combined`) — 0% win rate across 17 combined trials is
# a far stronger signal than a middling win rate at a larger n. CFB locks
# are untouched (72.7% win rate, only marginally negative on payout math —
# a completely different, much weaker pattern). Likely cause: CFB's
# confidence model is the weakest in the app (no real stats feed, see
# stats.py), and since the Top-25 gate means a CFB "underdog" is almost
# always the unranked side of a ranked-vs-unranked game, it's probably
# overestimating upset odds in what are usually lopsided games. Revisit if
# CFB ever gets a real stats-based confidence feed.
RETIRED_SEGMENTS = {("underdog", "cfb")}


def _allowed_for_paper_trading(row, signal_type):
    """Connor's explicit ask: most of his CFB paper-trading losses were on
    unranked teams — small/mid-major games where this app's CFB signal (no
    real team-stats feed behind it, unlike NFL/NBA — see stats.py) is least
    reliable. NCAAF bets are now gated to games where at least one side is
    currently AP Top 25 ranked; every other league is untouched."""
    if (signal_type, row["league"]) in RETIRED_SEGMENTS:
        return False
    if row["league"] != "cfb":
        return True
    team_names = [o["name"] for o in row.get("outcomes", [])]
    return rankings.is_ranked_matchup(team_names)


def _soonest_first(rows):
    """Connor's explicit ask: he doesn't want to keep waiting on results, so
    when there are more eligible signals than a strategy can act on (the
    per-league pending cap below), the games that actually get bet on
    should be the ones starting soonest — today's games, not ones days
    out — so bets resolve and feed the calibration/learning loop faster.
    Rows with no parseable start time sort last, never first."""
    return sorted(rows, key=lambda r: r.get("game_start") or "9999")


# How far ahead "happening tonight" reaches — deliberately a rolling window
# (hours from now), not a calendar-day check: a 10pm Eastern tipoff is
# already "tomorrow" in UTC, and this app has no per-user timezone to
# compare a calendar date against correctly.
TONIGHT_WINDOW_HOURS = 18


def _happening_soon(game_start_iso):
    if not game_start_iso:
        return False
    try:
        game_start = datetime.fromisoformat(game_start_iso)
    except ValueError:
        return False
    return game_start <= datetime.now(timezone.utc) + timedelta(hours=TONIGHT_WINDOW_HOURS)

# Caps how many simultaneous pending bets any one league can hold, so a
# league that happens to throw off an unusually large batch of simultaneous
# high-confidence signals on a given night (observed in practice: NHL on a
# heavy slate) can't eat the whole bankroll before other sports' signals get
# a turn. Existing bets already placed before this cap existed aren't
# touched; it only gates new placements going forward.
#
# Connor's explicit ask: tonight's/live games should never sit crowded out
# behind this cap by bets already placed on days-out games — if the cap is
# full and a new signal is happening soon (_happening_soon), it bumps the
# single furthest-out pending bet in that league that ISN'T happening soon
# (voided, stake refunded) rather than being skipped. A cap full of
# tonight's own games is never touched by this — only genuinely distant
# bets ever get bumped, and only to make room for something more
# time-sensitive.
MAX_PENDING_PER_LEAGUE = 4


def _bump_for_tonight(state, league):
    candidates = [
        b
        for b in state["bets"]
        if b["status"] == "pending" and b["league"] == league and not _happening_soon(b.get("game_start"))
    ]
    if not candidates:
        return False
    victim = max(candidates, key=lambda b: b.get("game_start") or "")
    state["balance"] = round(state["balance"] + victim["stake"], 4)
    state["bets"].remove(victim)
    return True

CONFIDENCE_BUCKETS = [(0.0, 0.2), (0.2, 0.35), (0.35, 0.5), (0.5, 0.6), (0.6, 0.7), (0.7, 0.8), (0.8, 0.9), (0.9, 1.01)]

# A (signal_type, league) combo only gets paused once it's lost money across
# enough settled bets that it looks like a real pattern, not one bad beat —
# below this count nothing is ever paused, however it's done so far.
MIN_SEGMENT_SAMPLES = 10

# Shared learning knobs for any strategy that sizes its stake adaptively
# (`combined`, and `locks` since Connor's explicit ask to size locks bets
# the same way). Below ADAPTIVE_MIN_SAMPLES settled bets in a
# (signal_type, league) segment there's no real track record yet, so it
# bets at the flat baseline; above that, stake scales with that segment's
# own realized ROI (pnl / staked) — 0% ROI stays at 1.0x (baseline), +75%
# or better maxes out at 1.75x, -60% or worse floors at 0.4x, clamped to
# the two bounds below. This is deliberately a small, inspectable rule
# (not a trained model): bet bigger where this account has actually been
# PROFITABLE, smaller where it hasn't, and let MIN_SEGMENT_SAMPLES's
# existing hard pause (above) take over entirely once a segment is a
# confirmed loser.
#
# Originally scaled off win_rate - 0.5 instead of ROI — Connor caught the
# flaw (2026-11-01): win rate vs. a 50% coin-flip baseline makes no sense
# for a bet type whose breakeven win rate isn't 50%. Underdog bets are
# bought cheap (often 15-45c), so a 35-40% win rate there is genuinely
# profitable, not "below average" — the old formula was shrinking stakes
# on the single most profitable segment in the whole system (NBA
# underdog) for exactly that reason. ROI already nets out each segment's
# own breakeven price, so it scales correctly for underdogs and locks
# alike without needing to know what "normal" looks like for either.
#
# Originally scaled off each segment's ALL-TIME cumulative ROI — flagged
# as a design gap 2026-11-07 and fixed 2026-12-15: cumulative ROI reacts
# far too slowly to a hot segment going cold (confirmed in practice: NBA
# underdog rode a hot streak's inflated all-time ROI into oversized stakes
# right as it flipped to a real 7-for-9 losing streak). ROI is now
# computed only from each segment's most recent ADAPTIVE_WINDOW settled
# bets, so sizing tracks recent form instead of ancient history.
ADAPTIVE_MIN_SAMPLES = 5
ADAPTIVE_WINDOW = 15  # most recent settled bets per segment the stake sizing looks at
ADAPTIVE_MIN_STAKE_MULT = 0.4
ADAPTIVE_MAX_STAKE_MULT = 1.75


def _settled_by_current_model(state):
    return [b for b in state["bets"] if b["status"] != "pending" and b.get("model") == MODEL_VERSION]


def _flat_stake(state, signal, row, signal_type):
    return FLAT_STAKE


def _recent_segment_roi(settled, signal_type, league):
    """Same per-segment ROI _segment_performance reports, but only over
    that segment's most recent ADAPTIVE_WINDOW settled bets — see
    ADAPTIVE_WINDOW above for why recency, not all-time history, is what
    stake sizing should track. Returns (count, roi_pct); roi_pct is None
    with nothing staked (shouldn't happen for a real settled bet, but
    mirrors _segment_performance's own guard)."""
    segment_bets = sorted(
        (b for b in settled if b["signal_type"] == signal_type and b["league"] == league),
        key=lambda b: b["settled_at"],
    )[-ADAPTIVE_WINDOW:]
    if not segment_bets:
        return 0, None
    pnl = sum(b["pnl"] for b in segment_bets)
    staked = sum(b["stake"] for b in segment_bets)
    roi_pct = round(pnl / staked * 100, 2) if staked else None
    return len(segment_bets), roi_pct


def _adaptive_stake(state, signal, row, signal_type):
    """Learns from this account's RECENT settled history by scaling the
    stake to how well this exact (signal_type, league) segment has
    performed over its last ADAPTIVE_WINDOW settled bets, before a
    confirmed loser gets fully paused upstream (_run_strategy's
    MIN_SEGMENT_SAMPLES gate, which still looks at all-time history —
    pausing a real loser should never un-pause just because its most
    recent handful of bets happened to go well)."""
    settled = _settled_by_current_model(state)
    count, roi_pct = _recent_segment_roi(settled, signal_type, row["league"])
    if count < ADAPTIVE_MIN_SAMPLES or roi_pct is None:
        return FLAT_STAKE
    roi_fraction = roi_pct / 100  # e.g. +75.0 -> 0.75
    multiplier = max(ADAPTIVE_MIN_STAKE_MULT, min(ADAPTIVE_MAX_STAKE_MULT, 1.0 + roi_fraction))
    return round(FLAT_STAKE * multiplier, 4)


# `locks`'s own live dip-buying — Connor's explicit ask: besides the pregame
# base bet, buy a lock-level favorite mid-game once it is this much cheaper
# than the first price seen for it.
LOCKS_LIVE_DIP_THRESHOLD = 0.03  # 3+ cents, Connor's own example

_PRICE_WATCH_REDIS_KEY = "polymarket-bet-calculator:locks_price_watch"
_PRICE_WATCH_LOCAL_KEY = "locks_price_watch"
_PRICE_WATCH_MAX_AGE_HOURS = 72  # prunes itself; a game is long resolved by then


def update_price_watch(rows):
    """Tracks the earliest-ever-seen price for every outcome in every
    paper-trading-league game — not just lock candidates, since the whole
    point is having a real "before" price for a team even before it
    becomes a lock. Call once per scan, before placing any bets. Entries
    are immutable once set (the first price seen is "before", forever) and
    self-prune after _PRICE_WATCH_MAX_AGE_HOURS."""
    redis_key, local_key = _PRICE_WATCH_REDIS_KEY, _PRICE_WATCH_LOCAL_KEY
    watch = store.load(redis_key, local_key, {})
    now = datetime.now(timezone.utc)
    changed = False

    for row in rows:
        for outcome in row.get("outcomes", []):
            price = outcome.get("best_ask")
            if price is None:
                continue
            key = f"{row['event_id']}:{outcome['name']}"
            if key not in watch:
                watch[key] = {"price": price, "seen_at": now.isoformat()}
                changed = True

    cutoff = now - timedelta(hours=_PRICE_WATCH_MAX_AGE_HOURS)
    stale = [k for k, v in watch.items() if datetime.fromisoformat(v["seen_at"]) < cutoff]
    for k in stale:
        del watch[k]
        changed = True

    if changed:
        store.save(redis_key, local_key, watch)
    return watch


def _live_dip_signal(row, watch):
    """A team first seen at lock-level odds whose price has since dropped at
    least LOCKS_LIVE_DIP_THRESHOLD during the game. Paper-only: a falling
    price usually means the team is playing worse, so this is a rule being
    tested, not a measured edge, and it isn't shown as a pick."""
    if row.get("status") != "live":
        return None
    for o in row.get("outcomes", []):
        price, first = o.get("best_ask"), watch.get(f"{row['event_id']}:{o['name']}")
        if not price or not first or o.get("live_prob") is None:
            continue
        if (
            first["price"] >= confidence.LOCK_MIN_CONFIDENCE
            and price >= confidence.LOCK_MIN_PRICE
            and round(first["price"] - price, 4) >= LOCKS_LIVE_DIP_THRESHOLD
        ):
            return {"outcome": o["name"], "confidence": o["live_prob"], "market_price": price, "basis": "live"}
    return None


def _locks_stake(state, signal, row, signal_type):
    """`locks`'s own stake rule: the normal adaptive "base bet" pregame
    (same as combined), but a flat FLAT_STAKE for a live dip-buy entry —
    Connor's explicit ask to keep those smaller/more conservative than the
    learned pregame sizing, since a live dip is a different, more
    opportunistic kind of entry. Live lock bets only ever come from
    _live_dip_signal, so "live" alone tells the two apart here."""
    if row.get("status") == "live":
        return FLAT_STAKE
    return _adaptive_stake(state, signal, row, signal_type)


# Each strategy runs against the exact same incoming signals (this app's
# existing underdog/lock thresholds already applied upstream in
# confidence.py — a strategy here can only ADD a stricter filter on top,
# never loosen below what confidence.py already required, since anything
# looser was already discarded before reaching paper_trading at all).
# `stake_for(state, signal, row, signal_type)` — row/signal_type are only
# used by the adaptive strategies' sizing; flat-stake strategies ignore them.
# `live_dips` — also buys _live_dip_signal entries; only `locks` does.
STRATEGIES = {
    "underdogs": {
        "label": "Underdogs only — flat $5 stake",
        "filter_underdog": lambda s: True,
        "filter_lock": lambda s: False,
        "stake_for": _flat_stake,
        "live_dips": False,
    },
    "locks": {
        "label": "Locks only — base bet learns from track record pregame, flat $5 on a live dip",
        "filter_underdog": lambda s: False,
        "filter_lock": lambda s: True,
        "stake_for": _locks_stake,
        "live_dips": True,
    },
    "combined": {
        "label": "Combined — underdogs + locks, stake learns from this account's own track record",
        "filter_underdog": lambda s: True,
        "filter_lock": lambda s: True,
        "stake_for": _adaptive_stake,
        "live_dips": False,
    },
}


def _default_state():
    return {"starting_balance": STARTING_BALANCE, "balance": STARTING_BALANCE, "bets": []}


def _state_keys(strategy_id):
    local_key = f"paper_trades_{strategy_id}"
    return f"polymarket-bet-calculator:paper_trades:{strategy_id}", local_key


def _load_state(strategy_id):
    redis_key, local_key = _state_keys(strategy_id)
    return store.load(redis_key, local_key, _default_state())


def _save_state(state, strategy_id):
    redis_key, local_key = _state_keys(strategy_id)
    store.save(redis_key, local_key, state)


def _already_bet(state, event_id, outcome):
    return any(b["event_id"] == event_id and b["outcome"] == outcome for b in state["bets"])


def add_funds(amount, strategy_id):
    """Tops up one strategy's paper bankroll without touching existing
    bets/history — e.g. when it's run low on uncommitted cash but there are
    fresh signals worth tracking right now."""
    state = _load_state(strategy_id)
    state["balance"] = round(state["balance"] + amount, 4)
    _save_state(state, strategy_id)
    return state["balance"]


def _place_one(state, row, signal, signal_type, stake=None):
    price = signal.get("market_price")
    if not price or price <= 0:
        return None
    stake = FLAT_STAKE if stake is None else stake
    stake = min(stake, state["balance"])
    if stake <= 0:
        return None
    shares = round(stake / (price + fairvalue.taker_fee(price)), 4)
    bet = {
        "id": uuid.uuid4().hex[:10],
        "event_id": row["event_id"],
        "league": row["league"],
        "title": row["title"],
        "outcome": signal["outcome"],
        # What settle_pending_bets compares the real winning side against —
        # equal to `outcome` for every moneyline bet (team name) this app
        # places today, kept separate for forward-compatibility with any
        # future signal type whose outcome label and resolution key differ.
        "settlement_key": signal.get("settlement_key", signal["outcome"]),
        "token_id": signal.get("token_id"),
        "model": MODEL_VERSION,
        "signal_type": signal_type,  # "underdog" | "lock"
        "game_start": row.get("game_start"),
        "basis": signal.get("basis"),
        "confidence": signal["confidence"],
        "price": price,
        "stake": round(stake, 4),
        "shares": shares,
        "placed_at": datetime.now(timezone.utc).isoformat(),
        "status": "pending",
        "settled_at": None,
        "payout": None,
        "pnl": None,
        "polymarket_url": row.get("polymarket_url"),
    }
    state["balance"] = round(state["balance"] - stake, 4)
    state["bets"].append(bet)
    return bet


def _segment_performance(settled_bets):
    """Win rate, net P/L, and realized ROI per (signal_type, league) combo —
    the unit this app can actually act on ("stop making NHL lock bets", not
    "stop trusting 87% confidence"). A segment is flagged `paused` once it
    has lost money across MIN_SEGMENT_SAMPLES+ settled bets — enough tries
    that a real pattern, not one bad beat, is more likely than not."""
    agg = {}
    for b in settled_bets:
        key = (b["signal_type"], b["league"])
        a = agg.setdefault(key, {"count": 0, "wins": 0, "pnl": 0.0, "staked": 0.0})
        a["count"] += 1
        a["pnl"] += b["pnl"]
        a["staked"] += b["stake"]
        if b["status"] == "won":
            a["wins"] += 1

    result = []
    for (signal_type, league), a in sorted(agg.items()):
        result.append(
            {
                "signal_type": signal_type,
                "league": league,
                "count": a["count"],
                "win_rate": round(a["wins"] / a["count"], 4),
                "pnl": round(a["pnl"], 4),
                "roi_pct": round(a["pnl"] / a["staked"] * 100, 2) if a["staked"] else None,
                "paused": a["count"] >= MIN_SEGMENT_SAMPLES and a["pnl"] < 0,
            }
        )
    return result


def _run_strategy(strategy_id, cfg, all_rows, underdog_rows, lock_rows, watch):
    """Places new bets for one strategy against the current signal set,
    subject to the same gates every strategy gets regardless of its own
    filter/stake rules:
    - a (signal_type, league) combo in RETIRED_SEGMENTS is skipped outright,
      and CFB games must additionally be a ranked matchup
      (_allowed_for_paper_trading); every other league is untouched,
    - a (signal_type, league) combo currently flagged `paused` by this
      strategy's own _segment_performance (it has lost money across enough
      of ITS OWN settled bets to trust the pattern — each strategy's pause
      state is independent, since they place different bets), and
    - a league that already holds MAX_PENDING_PER_LEAGUE of this strategy's
      own pending bets, so one league's glut of signals can't crowd out
      every other sport within this strategy's bankroll — unless the new
      signal is happening tonight, in which case it bumps the single
      furthest-out non-tonight pending bet in that league instead of being
      skipped (_bump_for_tonight).
    Settles this strategy's pending bets first, so placement decisions use
    the freshest balance/history available. Idempotent — safe to call on
    every scan."""
    state = settle_pending_bets(strategy_id)
    placed = []
    settled = _settled_by_current_model(state)
    paused = {
        (s["signal_type"], s["league"]) for s in _segment_performance(settled) if s["paused"]
    }
    pending_by_league = Counter(b["league"] for b in state["bets"] if b["status"] == "pending")

    def _try_place(row, signal, signal_type):
        """Returns True if the caller should stop processing further rows
        in this list (bankroll exhausted) — False otherwise, whether or not
        a bet actually got placed."""
        if state["balance"] < MIN_BALANCE_TO_BET:
            return True
        if not _allowed_for_paper_trading(row, signal_type):
            return False
        if _already_bet(state, row["event_id"], signal["outcome"]):
            return False
        if (signal_type, row["league"]) in paused:
            return False
        if pending_by_league[row["league"]] >= MAX_PENDING_PER_LEAGUE:
            if not _happening_soon(row.get("game_start")):
                return False
            if not _bump_for_tonight(state, row["league"]):
                return False  # cap is full of tonight's own games too — nothing to give up
            pending_by_league[row["league"]] -= 1
        stake = cfg["stake_for"](state, signal, row, signal_type)
        bet = _place_one(state, row, signal, signal_type, stake)
        if bet:
            placed.append(bet)
            pending_by_league[row["league"]] += 1
        return False

    for row in _soonest_first(underdog_rows):
        signal = row.get("underdog_bet")
        if signal and cfg["filter_underdog"](signal) and _try_place(row, signal, "underdog"):
            break

    for row in _soonest_first(lock_rows):
        signal = row.get("lock")
        if signal and cfg["filter_lock"](signal) and _try_place(row, signal, "lock"):
            break

    for row in _soonest_first(all_rows) if cfg["live_dips"] else []:
        signal = _live_dip_signal(row, watch)
        if signal and _try_place(row, signal, "lock"):
            break

    if placed:
        _save_state(state, strategy_id)
    return placed


def run_all_strategies(all_rows, underdog_rows, lock_rows):
    """Runs every registered strategy (STRATEGIES) against the same signal
    set — the actual "keep searching for a winning strategy" loop: each
    strategy accumulates its own real settlement history independently, so
    comparing them (get_strategy_comparison) over enough settled bets is
    what actually answers the question, not any single tuning pass.

    `all_rows` is every paper-trading-league row, not just ones with a
    qualifying signal — update_price_watch needs to see a team's price
    before it becomes a lock, not just once it already is one."""
    watch = update_price_watch(all_rows)
    placed = {}
    for strategy_id, cfg in STRATEGIES.items():
        placed[strategy_id] = _run_strategy(strategy_id, cfg, all_rows, underdog_rows, lock_rows, watch)
    return placed


def settle_pending_bets(strategy_id):
    state = _load_state(strategy_id)
    changed = False
    for bet in state["bets"]:
        if bet["status"] != "pending":
            continue
        try:
            winner = polymarket.fetch_event_resolution(bet["event_id"])
        except Exception:
            continue
        if winner is None:
            continue
        won = winner == bet.get("settlement_key", bet["outcome"])
        payout = round(bet["shares"], 4) if won else 0.0
        bet["status"] = "won" if won else "lost"
        bet["settled_at"] = datetime.now(timezone.utc).isoformat()
        bet["payout"] = payout
        bet["pnl"] = round(payout - bet["stake"], 4)
        state["balance"] = round(state["balance"] + payout, 4)
        changed = True
    if changed:
        _save_state(state, strategy_id)
    return state


def get_summary(strategy_id):
    state = settle_pending_bets(strategy_id)  # always catch up settlements before reporting
    bets = state["bets"]
    settled = [b for b in bets if b["status"] != "pending"]
    pending = [b for b in bets if b["status"] == "pending"]
    wins = [b for b in settled if b["pnl"] > 0]

    total_pnl = round(sum(b["pnl"] for b in settled), 4)
    win_rate = round(len(wins) / len(settled), 4) if settled else None

    history = [
        {"timestamp": None, "balance": state["starting_balance"], "label": "Start"}
    ]
    running = state["starting_balance"]
    for b in sorted(settled, key=lambda x: x["settled_at"]):
        running = round(running + b["pnl"], 4)
        history.append(
            {
                "timestamp": b["settled_at"],
                "balance": running,
                "label": f"{b['title']} — {b['outcome']} ({b['status']})",
            }
        )

    current = _settled_by_current_model(state)
    calibration = []
    for lo, hi in CONFIDENCE_BUCKETS:
        bucket = [b for b in current if lo <= b["confidence"] < hi]
        if not bucket:
            continue
        actual = sum(1 for b in bucket if b["pnl"] > 0) / len(bucket)
        avg_conf = sum(b["confidence"] for b in bucket) / len(bucket)
        calibration.append(
            {
                "range": f"{int(lo * 100)}-{int(min(hi, 1.0) * 100)}%",
                "avg_predicted_confidence": round(avg_conf, 4),
                "actual_win_rate": round(actual, 4),
                "count": len(bucket),
            }
        )

    return {
        "starting_balance": state["starting_balance"],
        "balance": round(state["balance"], 4),
        "total_pnl": total_pnl,
        "win_rate": win_rate,
        "settled_count": len(settled),
        "pending_count": len(pending),
        "history": history,
        "calibration": calibration,
        "segment_performance": _segment_performance(current),
        "bets": sorted(bets, key=lambda b: b["placed_at"], reverse=True),
    }


def get_strategy_comparison():
    """The actual answer to "which strategy works": each registered
    strategy's real P/L and ROI against its own independent paper bankroll,
    side by side. Early on (few settled bets per strategy) this will look
    like noise — that's correct and expected, not a bug; a meaningful gap
    only means something once settled_count is comfortably into the tens
    per strategy. Don't declare a winner off this before then.

    ROI is realized P/L only (settled bets' outcomes), never the stake
    currently tied up in pending bets — Connor's explicit ask: placing a
    bet shouldn't itself move ROI, only winning or losing one should."""
    comparison = []
    for strategy_id, cfg in STRATEGIES.items():
        s = get_summary(strategy_id)
        starting = s["starting_balance"]
        roi_pct = round(s["total_pnl"] / starting * 100, 2) if starting else None
        comparison.append(
            {
                "strategy_id": strategy_id,
                "label": cfg["label"],
                "balance": s["balance"],
                "roi_pct": roi_pct,
                "total_pnl": s["total_pnl"],
                "win_rate": s["win_rate"],
                "settled_count": s["settled_count"],
                "pending_count": s["pending_count"],
            }
        )

    comparison.sort(key=lambda c: (c["roi_pct"] is None, -(c["roi_pct"] or 0)))
    return comparison
