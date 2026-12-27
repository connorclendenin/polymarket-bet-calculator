"""Win chance and hold-or-sell math for open polymarket.us positions.

Selling pays `sell_value` now; holding pays `hold_value` on average (win
chance x $1 per share). Whichever is larger is the call. The account's own
`cashValue` isn't used: it is a last-trade or purchase-price mark, not an
offer. Parlays have no public order book, so for those only the break-even
cash-out offer is known.
"""

import re
from datetime import date

import fairvalue
import us_api


def _value(field):
    try:
        return float(field["value"])
    except (KeyError, TypeError, ValueError):
        return None


def _sportsbook_prob(pick):
    """DraftKings' no-vig chance for a pregame game-winner pick (a parlay leg
    or a position's marketMetadata), or None. Slugs look like
    aec-nfl-ari-no-2026-12-27-v2."""
    match = re.match(r"aec-([a-z]+)-.*?(\d{4}-\d{2}-\d{2})", pick.get("slug") or "")
    team = pick.get("team") or {}
    names = {fairvalue._norm(team.get("name")), fairvalue._norm(team.get("alias"))} - {""}
    if not match or match[1] not in fairvalue.LEAGUES or not names:
        return None
    for line in fairvalue.fetch_lines(match[1], date.fromisoformat(match[2])):
        for team_names, prob in line["teams"]:
            if names & team_names:
                return prob
    return None


def _blend(market, book):
    return market if book is None else (market + book) / 2


def leg_prob(leg):
    state = (leg.get("state") or "").rsplit("_", 1)[-1]
    if state in ("WON", "LOST"):
        return 1.0 if state == "WON" else 0.0
    market = _value(leg.get("indicativePrice"))
    if state != "PENDING" or market is None:
        return None
    return _blend(market, None if leg.get("live") else _sportsbook_prob(leg))


def evaluate(slug, position, combo_prob):
    """{win_prob, hold_value, sell_value, call}; None where unknown."""
    qty = float(position.get("netPositionDecimal") or 0)
    shares = abs(qty)
    result = {"win_prob": combo_prob, "hold_value": None, "sell_value": None, "call": None}
    if not shares or position.get("expired"):
        return result

    if not position.get("comboLegDetails"):
        quote = us_api.fetch_quote(slug) or {}
        bid, ask = _value(quote.get("bestBid")), _value(quote.get("bestAsk"))
        if bid is None or ask is None or ask - bid > fairvalue.MAX_SPREAD:
            return result
        # A negative quantity is the other side of the contract, sold at 1 - ask.
        mid = (bid + ask) / 2 if qty > 0 else 1 - (bid + ask) / 2
        price = bid if qty > 0 else 1 - ask
        result["win_prob"] = _blend(mid, _sportsbook_prob(position.get("marketMetadata") or {}))
        result["sell_value"] = shares * (price - fairvalue.taker_fee(price))

    if result["win_prob"] is not None:
        result["hold_value"] = shares * result["win_prob"]
        if result["sell_value"] is not None:
            result["call"] = "sell" if result["sell_value"] > result["hold_value"] else "hold"
    return result
