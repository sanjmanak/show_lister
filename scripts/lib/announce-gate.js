/**
 * Comedy Houston: LLM screen for "just announced" listings (shared).
 *
 * Decides whether a new listing is a headline show by a named, recognizable
 * comedian and returns the name as fans write it. Used by
 * scripts/post-announcements.js (daily cards, retired 2026-12-28) and
 * scripts/build-announced-slide.js (second slide of the weekly roundup).
 */

"use strict";

async function llmGate(a) {
  const { chatCompletion, stripFences } = require("./openai");
  const system =
    "You screen new Houston comedy listings for an Instagram 'Just announced' post. " +
    "Only a headline show by a named, recognizable stand-up comedian (or comedy duo/podcast act) qualifies: " +
    "someone with specials, TV, a national tour, or a large following. Showcases, open mics, recurring series, " +
    "improv nights, drag brunches, tribute acts, festivals without a named headliner, and anything you cannot " +
    "identify with confidence do NOT qualify. Never invent credits. Reply with JSON only.";
  const { displayVenue } = require("./announce-card");
  const user = `Listing title: ${a.name}
Venue: ${displayVenue(a.venue)}
Date: ${a.date}${a.time ? " " + a.time : ""}
Price: ${a.price_min != null ? "$" + a.price_min : "unknown"}${a.price_max != null ? " to $" + a.price_max : ""}
Source: ${a.source}

Return JSON:
{
  "qualifies": true|false,
  "performer_name": "the comedian's name as fans write it, or null",
  "confidence": 0.0-1.0,
  "reason": "one short sentence",
  "hook": "one line, max 110 characters, written like a headline a comedy editor would run: a concrete credential or reason to care (a named special, a show they host, a tour name, a milestone) with some attitude. Examples of the register: 'Two Netflix specials and a sitcom later, the Tennessee grandmother is playing arenas.' / 'The Chelsea Lately host, back on the road with new material.' Do NOT mention the venue, the city or the date here. No hype words, no exclamation points, no emojis, no em dashes.",
  "caption": "1 to 2 short sentences that do NOT repeat the hook: where and when (venue name, date written out), plus one specific detail if you have one. Then end with exactly: Tickets on sale now. Link in bio. No hashtags, no emojis, no em dashes, no exclamation points."
}

Banned words and shapes anywhere in hook or caption: "brings", "takes the stage", "comes to", "heads to", "hits", "don't miss", "must-see", "get ready", "hilarious", "iconic", "legendary", rhetorical questions.`;
  const text = await chatCompletion({ system, user, maxTokens: 600, effort: "low", jsonMode: true });
  const parsed = JSON.parse(stripFences(text));
  return parsed;
}

module.exports = { llmGate };
