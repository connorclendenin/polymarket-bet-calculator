"""Turns each game's fair win probability (fairvalue.py) into signals: an
underdog or a favorite ("lock") whose fair probability beats what it costs to
buy, fee included.
"""

import fairvalue
import matcher
import stats

# Fair probability must beat price + fee by this much.
MIN_NET_EDGE = 0.01

LOCK_MIN_CONFIDENCE = 0.80

# The main list, by Connor's request: likely winners that still pay well.
# These are the bar for being shown, not evidence of an edge.
CONFIDENT_MIN_PROB = 0.60
CONFIDENT_MIN_PROFIT = 0.40  # profit per $1 staked, after the fee
LOCK_MIN_PRICE = 0.55  # below this it's really an underdog play, not a lock
LOCK_MAX_PRICE = 0.90  # above this the payout is too thin to bother calling out

KELLY_FRACTION = 0.25  # quarter-Kelly — full Kelly is too aggressive given model uncertainty
MAX_STAKE_PCT_OF_BALANCE = 0.15  # never suggest more than 15% of buying power on one bet
MIN_MEANINGFUL_BALANCE = 0.50  # below this, a sized stake is just noise


def _resolve_home_away(outcomes):
    home = next((o for o in outcomes if o.get("home_away") == "home"), None)
    away = next((o for o in outcomes if o.get("home_away") == "away"), None)
    if home and away:
        return home, away
    # Fallback: Polymarket lists outcomes [away, home] in practice, but this
    # isn't guaranteed — flagged as a known limitation when metadata is missing.
    if len(outcomes) == 2:
        return outcomes[1], outcomes[0]
    return None, None


def attach_model_confidence(row, game):
    _attach_profiles(row, game)
    market = fairvalue.market_probs(row["outcomes"])
    book = None if row["status"] == "live" else fairvalue.sportsbook_probs(game)
    if not market and not book:
        row["model_basis"] = "insufficient_data"
        return

    row["model_basis"] = "market+sportsbook" if market and book else "market" if market else "sportsbook"
    key = "live_prob" if row["status"] == "live" else "model_prob"
    for o in row["outcomes"]:
        probs = [source[o["name"]] for source in (market, book) if source]
        o[key] = round(sum(probs) / len(probs), 4)
        if book:
            o["sportsbook_prob"] = round(book[o["name"]], 4)


def _attach_profiles(row, game):
    """Season stats for the "Why?" panel. Shown for context, not used in the
    probability."""
    if not stats.is_supported(game["league"]):
        return
    for o in row["outcomes"]:
        team_id = stats.find_espn_team_id(game["league"], o["name"])
        profile = stats.team_profile(game["league"], team_id) if team_id else None
        if profile:
            o["profile"] = profile


def _find_live_score(league, home_name, away_name):
    if not stats.is_supported(league):
        return None
    home_id = stats.find_espn_team_id(league, home_name)
    away_id = stats.find_espn_team_id(league, away_name)
    if not home_id or not away_id:
        return None

    for g in stats.fetch_scoreboard(league):
        if g["state"] != "in":
            continue
        ids = set(g["team_scores"].keys())
        if {str(home_id), str(away_id)} <= ids:
            return {
                "home_score": g["team_scores"][str(home_id)]["score"],
                "away_score": g["team_scores"][str(away_id)]["score"],
                "period": g["period"],
                "detail": g["detail"],
                "espn_event_id": g["event_id"],
            }
    return None


def attach_live_score(row, game):
    if game.get("status") != "live":
        return
    home, away = _resolve_home_away(game["outcomes"])
    if not home or not away:
        return
    live = _find_live_score(game["league"], home["name"], away["name"])
    if live:
        row["live_score"] = {
            "home": live["home_score"],
            "away": live["away_score"],
            "detail": live["detail"],
            "espn_event_id": live["espn_event_id"],
        }


def _priced_pick(row, outcome):
    """What one outcome costs with the fee against its win chance, or None.
    Needs the sportsbook line: without it the fair price is just Polymarket's
    own midpoint, which can never beat the ask."""
    price = outcome.get("best_ask")
    if row["status"] == "live" or not price or row["model_basis"] != "market+sportsbook":
        return None
    cost = price + fairvalue.taker_fee(price)
    return {
        "outcome": outcome["name"],
        "confidence": outcome["model_prob"],
        "sportsbook_prob": outcome["sportsbook_prob"],
        "market_price": price,
        "cost": round(cost, 4),
        "edge": round(outcome["model_prob"] - cost, 4),
        "basis": "pregame",
        "payout_multiplier": round(1 / cost, 3),
    }


def _signal(row, outcome):
    pick = _priced_pick(row, outcome)
    return pick if pick and pick["edge"] >= MIN_NET_EDGE else None


def attach_confident_pick(row):
    for o in row["outcomes"]:
        pick = _priced_pick(row, o)
        if (
            pick
            and pick["confidence"] >= CONFIDENT_MIN_PROB
            and pick["payout_multiplier"] >= 1 + CONFIDENT_MIN_PROFIT
        ):
            row["confident_pick"] = pick


def attach_underdog_bet(row):
    found = [_signal(row, o) for o in row["outcomes"] if (o.get("best_ask") or 1) < 0.5]
    found = [s for s in found if s]
    if found:
        row["underdog_bet"] = max(found, key=lambda s: s["edge"])


def attach_lock(row):
    for o in row["outcomes"]:
        if LOCK_MIN_PRICE <= (o.get("best_ask") or 0) <= LOCK_MAX_PRICE:
            signal = _signal(row, o)
            if signal and signal["confidence"] >= LOCK_MIN_CONFIDENCE:
                row["lock"] = signal


def _kelly_fraction(confidence_prob, price):
    """Quarter-Kelly stake sizing. b = net odds (payout per $1 staked, minus
    the stake itself); full formula is f* = p - (1-p)/b, clamped at 0."""
    if price is None or not (0 < price < 1):
        return 0.0
    b = (1.0 / price) - 1.0
    if b <= 0:
        return 0.0
    f = confidence_prob - (1.0 - confidence_prob) / b
    return max(0.0, f) * KELLY_FRACTION


def attach_bet_sizing(row, buying_power):
    """Adds a suggested stake to row['underdog_bet'] and/or row['lock'],
    sized off the user's real polymarket.us buying power via quarter-Kelly,
    capped at MAX_STAKE_PCT_OF_BALANCE. Does nothing if buying_power is
    unavailable (no account connected) or too small to size meaningfully.
    """
    if buying_power is None:
        return
    if buying_power < MIN_MEANINGFUL_BALANCE:
        row["balance_too_low"] = True
        return

    for key in ("underdog_bet", "lock"):
        signal = row.get(key)
        if not signal:
            continue
        fraction = min(
            _kelly_fraction(signal["confidence"], signal["cost"]),
            MAX_STAKE_PCT_OF_BALANCE,
        )
        signal["suggested_stake"] = round(fraction * buying_power, 4)
        signal["suggested_stake_pct"] = round(fraction, 4)


def _slug_mentions_both_teams(slug, team_names):
    if not slug or not team_names:
        return False
    slug_lower = slug.lower()
    hits = 0
    for name in team_names:
        token = name.split()[-1].lower()  # last word, e.g. "Patriots" from "New England Patriots"
        if token and token in slug_lower:
            hits += 1
    return hits >= 2


def match_us_position_to_game(position_title, cached_rows):
    """Finds the cached scan row a real polymarket.us position's game
    belongs to, by team-name overlap — same technique as
    _slug_mentions_both_teams, just against the position's own title
    string instead of a slug. polymarket.us titles carry a city
    abbreviation prefix this app's own titles don't ("CHI Bears vs. SEA
    Seahawks" vs this app's "Bears vs. Seahawks"), and the two products
    share no event id at all, so name-overlap is the only way to join
    them. Returns None if nothing matches — callers must treat that as
    "no model data for this position," not an error."""
    if not position_title or not cached_rows:
        return None
    for row in cached_rows:
        names = [o["name"] for o in row.get("outcomes", []) if o.get("name")]
        if len(names) >= 2 and _slug_mentions_both_teams(position_title, names):
            return row
    return None


def attach_your_position(row, game, us_positions):
    """Flags when the user already holds a position in this game on their
    polymarket.us account, matched by team-name overlap with the position's
    market slug (the two Polymarket products don't share market ids, so
    there's no exact key to join on). Marks whether it conflicts with this
    row's underdog/lock signal when an outcome can be determined — the
    position schema isn't fully confirmed yet (the account had no open
    positions to inspect when this was built), so this degrades gracefully
    if expected fields are missing rather than guessing wrong.
    """
    if not us_positions:
        return

    for slug, position in us_positions.items():
        if not _slug_mentions_both_teams(slug, game.get("team_names", [])):
            continue

        outcome = position.get("outcome") or position.get("side")
        info = {
            "market_slug": slug,
            "outcome": outcome,
            "size": position.get("size"),
        }

        signal = row.get("underdog_bet") or row.get("lock")
        if outcome and signal:
            # `outcome` is the .us account's own full-name string ("San
            # Francisco 49ers"); `signal["outcome"]` is Polymarket's short
            # name ("49ers") — an exact-string compare here would read as
            # "conflicts" even when they're the same team held on the same
            # side. Caught and fixed alongside the live position tracker,
            # which hit the identical short-vs-full mismatch.
            info["conflicts"] = not matcher._team_in_name(signal["outcome"], outcome)

        row["your_position"] = info
        return


def attach_position_tracker(row):
    """For a live game where attach_your_position already found a real held
    position, attaches a live confidence reading for that position so it's
    never just silent. Two tiers:
    - "per_play": ESPN's own real per-play win-probability series (via
      stats.fetch_live_play_feed) when this league/game exposes one
      (confirmed: NFL and MLB do) — the number moves with every tracked
      play, not just when the score itself changes between polls.
    - "score_based": falls back to the same score/period-based live
      estimate already computed for every live game by attach_model_confidence
      (covers NBA/NHL too, the other two ESPN-mapped leagues) — coarser
      (only updates when polled, same as the rest of the app), but still a
      real number tied to your actual held side instead of nothing. CFB/CBB
      aren't ESPN-stat-mapped at all in this app, so still show nothing.
    """
    if row.get("status") != "live" or not row.get("your_position"):
        return

    home_out = next((o for o in row["outcomes"] if o.get("home_away") == "home"), None)
    away_out = next((o for o in row["outcomes"] if o.get("home_away") == "away"), None)
    if not home_out or not away_out:
        return

    # Polymarket's own outcome names are short ("49ers"); the .us position's
    # outcome field is the account's own full-name string ("San Francisco
    # 49ers") — same short-vs-full mismatch matcher.py already handles for
    # sportsbook-odds matching, so reuse it rather than requiring an exact
    # match that would never actually hit.
    position_outcome = row["your_position"].get("outcome") or ""
    tracks_home = matcher._team_in_name(home_out["name"], position_outcome)
    tracks_away = matcher._team_in_name(away_out["name"], position_outcome)
    matched_side = "home" if tracks_home else "away" if tracks_away else None

    espn_event_id = (row.get("live_score") or {}).get("espn_event_id")
    feed = stats.fetch_live_play_feed(row["league"], espn_event_id) if espn_event_id else []

    if feed:
        timeline = []
        for p in feed:
            home_pct = p["home_win_pct"]
            your_pct = (
                home_pct if tracks_home else round(1 - home_pct, 4) if tracks_away else None
            )
            timeline.append(
                {
                    "text": p["text"],
                    "period": p["period"],
                    "clock": p.get("clock"),
                    "scoring_play": p["scoring_play"],
                    "home_win_pct": home_pct,
                    "your_win_pct": your_pct,
                }
            )
        row["position_tracker"] = {
            "basis": "per_play",
            # None when the position's own outcome string couldn't be
            # matched to either team name — the "which side is mine" gap
            # already flagged as unverified on attach_your_position. The
            # feed and home-side probability still show in that case; only
            # `your_win_pct` is blank.
            "matched_side": matched_side,
            "home_team": home_out["name"],
            "away_team": away_out["name"],
            "timeline": timeline,
        }
        return

    your_pct = None
    if tracks_home and "live_prob" in home_out:
        your_pct = home_out["live_prob"]
    elif tracks_away and "live_prob" in away_out:
        your_pct = away_out["live_prob"]
    if your_pct is None:
        return  # no live model for this league (e.g. CFB/CBB) — show nothing rather than guess

    row["position_tracker"] = {
        "basis": "score_based",
        "matched_side": matched_side,
        "home_team": home_out["name"],
        "away_team": away_out["name"],
        "current_your_pct": round(your_pct, 4),
        "live_detail": (row.get("live_score") or {}).get("detail"),
    }
