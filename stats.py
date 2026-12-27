"""Team season stats and live scores from ESPN's public endpoints (keyless).

Context only: the win probability comes from market prices (fairvalue.py),
because adding these stats made it less accurate.
"""

import re
from datetime import datetime, timezone

import requests

from cache import TTLCache

ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports"

ESPN_SPORT_PATH = {
    "nfl": "football/nfl",
    "nba": "basketball/nba",
    "mlb": "baseball/mlb",
    "nhl": "hockey/nhl",
}

_cache = TTLCache()
_TEAMS_TTL = 86400
_SCHEDULE_TTL = 3600
_SCOREBOARD_TTL = 20
_FAIL_TTL = 30  # ESPN's unofficial API is occasionally slow/unresponsive; don't
# retry the same team repeatedly within one scan when it just failed — a short
# negative cache lets the scan move on fast while still recovering quickly
# once ESPN is responsive again.


def _get(url, params=None, timeout=6):
    resp = requests.get(url, params=params, timeout=timeout)
    resp.raise_for_status()
    return resp.json()


def _normalize(name):
    return re.sub(r"[^a-z0-9]", "", (name or "").lower())


def is_supported(league):
    return league in ESPN_SPORT_PATH


def fetch_espn_teams(league):
    cache_key = f"espn_teams:{league}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    try:
        path = ESPN_SPORT_PATH[league]
        data = _get(f"{ESPN_BASE}/{path}/teams", params={"limit": 60})
        teams = [
            {
                "id": t["team"]["id"],
                "abbreviation": t["team"].get("abbreviation", ""),
                "display_name": t["team"].get("displayName", ""),
                "short_name": t["team"].get("shortDisplayName", ""),
            }
            for t in data["sports"][0]["leagues"][0]["teams"]
        ]
    except requests.exceptions.RequestException:
        _cache.set(cache_key, [], _FAIL_TTL)
        return []

    _cache.set(cache_key, teams, _TEAMS_TTL)
    return teams


def find_espn_team_id(league, polymarket_name):
    """Match a Polymarket team name/alias to an ESPN team id by abbreviation
    or name overlap. Returns None if no confident match is found."""
    teams = fetch_espn_teams(league)
    target = _normalize(polymarket_name)
    if not target:
        return None

    for t in teams:
        if _normalize(t["abbreviation"]) == target:
            return t["id"]

    for t in teams:
        norm_display = _normalize(t["display_name"])
        norm_short = _normalize(t["short_name"])
        if target in norm_display or norm_display in target or target == norm_short:
            return t["id"]

    return None


def fetch_team_schedule(league, espn_team_id):
    cache_key = f"espn_schedule:{league}:{espn_team_id}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    try:
        path = ESPN_SPORT_PATH[league]
        data = _get(f"{ESPN_BASE}/{path}/teams/{espn_team_id}/schedule")
    except requests.exceptions.RequestException:
        _cache.set(cache_key, [], _FAIL_TTL)
        return []

    games = []
    for event in data.get("events", []):
        comp = (event.get("competitions") or [{}])[0]
        state = comp.get("status", {}).get("type", {}).get("state")
        if state != "post":
            continue  # only completed games count toward form
        competitors = comp.get("competitors", [])
        me = next((c for c in competitors if c.get("team", {}).get("id") == str(espn_team_id)), None)
        opp = next((c for c in competitors if c.get("team", {}).get("id") != str(espn_team_id)), None)
        if not me or not opp:
            continue
        my_score = (me.get("score") or {}).get("value")
        opp_score = (opp.get("score") or {}).get("value")
        if my_score is None or opp_score is None:
            continue
        games.append(
            {
                "date": event.get("date"),
                "home_away": me.get("homeAway"),
                "won": bool(me.get("winner")),
                "points_for": my_score,
                "points_against": opp_score,
            }
        )
    games.sort(key=lambda g: g["date"])
    _cache.set(cache_key, games, _SCHEDULE_TTL)
    return games


def fetch_scoreboard(league):
    cache_key = f"espn_scoreboard:{league}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    try:
        path = ESPN_SPORT_PATH[league]
        data = _get(f"{ESPN_BASE}/{path}/scoreboard")
    except requests.exceptions.RequestException:
        _cache.set(cache_key, [], _FAIL_TTL)
        return []

    games = []
    for event in data.get("events", []):
        comp = (event.get("competitions") or [{}])[0]
        status = event.get("status", {})
        state = status.get("type", {}).get("state")
        competitors = comp.get("competitors", [])
        team_scores = {
            c.get("team", {}).get("id"): {
                "score": int(c["score"]) if c.get("score") not in (None, "") else None,
                "home_away": c.get("homeAway"),
                "abbreviation": c.get("team", {}).get("abbreviation"),
            }
            for c in competitors
        }
        games.append(
            {
                "event_id": event.get("id"),
                "state": state,  # "pre" | "in" | "post"
                "period": status.get("period"),
                "display_clock": status.get("displayClock"),
                "detail": status.get("type", {}).get("shortDetail"),
                "team_scores": team_scores,
            }
        )
    _cache.set(cache_key, games, _SCOREBOARD_TTL)
    return games


def _win_pct(games):
    if not games:
        return None
    return sum(1 for g in games if g["won"]) / len(games)


def team_profile(league, espn_team_id):
    """Season record, home/road split, last-10 form, and scoring margin."""
    games = fetch_team_schedule(league, espn_team_id)
    if not games:
        return None

    home_games = [g for g in games if g["home_away"] == "home"]
    away_games = [g for g in games if g["home_away"] == "away"]
    last10 = games[-10:]

    avg_for = sum(g["points_for"] for g in last10) / len(last10)
    avg_against = sum(g["points_against"] for g in last10) / len(last10)

    return {
        "games_played": len(games),
        "season_win_pct": _win_pct(games),
        "home_win_pct": _win_pct(home_games),
        "away_win_pct": _win_pct(away_games),
        "last10_win_pct": _win_pct(last10),
        "avg_points_for": round(avg_for, 1),
        "avg_points_against": round(avg_against, 1),
        "avg_margin": round(avg_for - avg_against, 1),
    }


_PLAY_FEED_TTL = 15  # genuinely live tracking wants fresher data than the 20s scoreboard poll


def fetch_live_play_feed(league, espn_event_id):
    """Per-play win-probability feed for one live game, using ESPN's own
    real win-probability series (`summary`'s `winprobability` field, keyed
    by play id) merged with that play's text/period/clock — not this app's
    own score-based heuristic, since that only changes when polled after a
    score update, while this genuinely varies with every play ESPN tracks
    one. Confirmed empirically: NFL and MLB both expose this; NHL's summary
    endpoint returns `winprobability: null` (no per-play model), so this
    returns [] there rather than fabricate per-play granularity that
    doesn't exist — the existing score/period-based live_win_prob is still
    the live estimate shown in that case. Returns entries in chronological
    order, oldest first."""
    cache_key = f"espn_playfeed:{league}:{espn_event_id}"
    cached = _cache.get(cache_key)
    if cached is not None:
        return cached

    try:
        path = ESPN_SPORT_PATH[league]
        data = _get(f"{ESPN_BASE}/{path}/summary", params={"event": espn_event_id}, timeout=8)
    except requests.exceptions.RequestException:
        _cache.set(cache_key, [], _FAIL_TTL)
        return []

    win_prob = data.get("winprobability") or []
    if not win_prob:
        _cache.set(cache_key, [], _FAIL_TTL)
        return []

    plays_by_id = {}
    drives = data.get("drives")
    if drives:  # football: plays nested under drives, not a flat top-level list
        for drive in drives.get("previous") or []:
            for p in drive.get("plays") or []:
                plays_by_id[p["id"]] = p
        for p in (drives.get("current") or {}).get("plays") or []:
            plays_by_id[p["id"]] = p
    else:  # baseball/other sports: already a flat top-level list
        for p in data.get("plays") or []:
            plays_by_id[p["id"]] = p

    feed = []
    for entry in win_prob:
        play = plays_by_id.get(entry.get("playId"))
        if not play or not play.get("text"):
            continue  # most plays carry a winprobability entry; skip any we can't label
        period = play.get("period") or {}
        feed.append(
            {
                "play_id": entry["playId"],
                "text": play["text"],
                "period": period.get("displayValue") or period.get("number"),
                "clock": (play.get("clock") or {}).get("displayValue"),
                "scoring_play": bool(play.get("scoringPlay")),
                "home_win_pct": round(entry["homeWinPercentage"], 4),
            }
        )

    _cache.set(cache_key, feed, _PLAY_FEED_TTL)
    return feed
