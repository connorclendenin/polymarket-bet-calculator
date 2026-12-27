"""Fair win probability from market prices.

Tested 2026-12-27 on 6,781 settled NFL/NBA/CFB/CBB games: ratings, records,
rest and form all made Polymarket's own pregame price less accurate, and
DraftKings' line matched it when both were taken at the same time. So the
estimate is the average of the two, and the team stats are display-only.
"""

import re
import unicodedata
from datetime import datetime, timedelta, timezone

import requests

from cache import TTLCache

ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports"
LEAGUES = {
    "nfl": ("football/nfl", None),
    "nba": ("basketball/nba", None),
    "cfb": ("football/college-football", "80"),
    "cbb": ("basketball/mens-college-basketball", "50"),
    "nhl": ("hockey/nhl", None),
    "mlb": ("baseball/mlb", None),
}
LOOKAHEAD_DAYS = 4  # books rarely post a moneyline earlier than this
MAX_SPREAD = 0.10  # a wider book has no meaningful midpoint

# polymarket.us taker fee per share is rate * p * (1 - p). Rate measured from
# the account's own December 2026 trades; it was 0.05 in June.
TAKER_FEE_RATE = 0.11

_cache = TTLCache()


def taker_fee(price):
    return TAKER_FEE_RATE * price * (1 - price)


def _norm(name):
    text = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]", "", text.lower())


def _implied(american):
    """'+145' / '-920' / 'EVEN' -> implied probability, None if unpriced."""
    text = str(american or "").strip().upper()
    if text in ("EVEN", "EV"):
        return 0.5
    try:
        odds = float(text)
    except ValueError:
        return None
    if abs(odds) < 100:
        return None
    return -odds / (100 - odds) if odds < 0 else 100 / (100 + odds)


def _team_names(team, league):
    keys = ["abbreviation", "displayName", "shortDisplayName", "location"]
    if league not in ("cfb", "cbb"):
        keys.append("name")  # college nicknames repeat across schools
    return {_norm(team.get(k)) for k in keys} - {""}


def _parse_event(event, league):
    if event.get("status", {}).get("type", {}).get("state") != "pre":
        return None  # a pregame line says nothing once the game is under way
    comp = event["competitions"][0]
    moneyline = ((comp.get("odds") or [None])[0] or {}).get("moneyline") or {}
    sides = {c["homeAway"]: c["team"] for c in comp["competitors"]}
    raw = {
        side: _implied(((moneyline.get(side) or {}).get("close") or {}).get("odds"))
        for side in ("home", "away")
    }
    if None in raw.values() or set(sides) != {"home", "away"}:
        return None
    total = raw["home"] + raw["away"]
    return {
        "start": datetime.fromisoformat(event["date"].replace("Z", "+00:00")),
        "teams": [(_team_names(sides[s], league), raw[s] / total) for s in ("home", "away")],
    }


def fetch_lines(league, us_date):
    key = f"{league}:{us_date}"

    def _load():
        path, group = LEAGUES[league]
        params = {"dates": us_date.strftime("%Y%m%d"), "limit": 300}
        if group:
            params["groups"] = group
        resp = requests.get(f"{ESPN_BASE}/{path}/scoreboard", params=params, timeout=8)
        resp.raise_for_status()
        return [p for p in (_parse_event(e, league) for e in resp.json().get("events", [])) if p]

    try:
        return _cache.get_or_set(key, 120, _load)
    except (requests.exceptions.RequestException, KeyError, ValueError):
        _cache.set(key, [], 30)  # don't wait out a timeout for every game when ESPN is down
        return []


def sportsbook_probs(game):
    """{outcome name: no-vig DraftKings probability}, or None if unmatched."""
    start = datetime.fromisoformat(game["game_start"])
    if game["league"] not in LEAGUES or start - datetime.now(timezone.utc) > timedelta(days=LOOKAHEAD_DAYS):
        return None
    names = [_norm(o["name"]) for o in game["outcomes"]]
    us_date = (start - timedelta(hours=5)).date()  # ESPN files games under the US Eastern date
    for line in fetch_lines(game["league"], us_date):
        if abs(line["start"] - start) > timedelta(hours=3):
            continue
        (team_a, prob_a), (team_b, prob_b) = line["teams"]
        if names[0] in team_a and names[1] in team_b:
            probs = (prob_a, prob_b)
        elif names[0] in team_b and names[1] in team_a:
            probs = (prob_b, prob_a)
        else:
            continue
        return {o["name"]: p for o, p in zip(game["outcomes"], probs)}
    return None


def market_probs(outcomes):
    """Order-book midpoints scaled to sum to 1, or None without a real book."""
    mids = []
    for o in outcomes:
        bid, ask = o.get("best_bid"), o.get("best_ask")
        if bid is None or ask is None or ask - bid > MAX_SPREAD:
            return None
        mids.append((bid + ask) / 2)
    total = sum(mids)
    return {o["name"]: m / total for o, m in zip(outcomes, mids)} if len(mids) == 2 and total else None
