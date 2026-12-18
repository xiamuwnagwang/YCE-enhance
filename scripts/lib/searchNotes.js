"use strict";

/**
 * Plain-language notes that travel at the top of `<search>`, so a reader knows
 * how much to trust this result before scrolling into the fragments.
 *
 * Every note is derived from a field already present in the search payload —
 * nothing here re-runs a search, calls a model or infers a new fact. That
 * constraint is the point: a note may only explain what the payload already
 * says, so it can never disagree with the diagnostics below it.
 */

function tooLong(value) {
  return value === null || value === undefined || value === "";
}

function buildSearchNotes(search) {
  if (!search || typeof search !== "object") return [];
  const notes = [];
  const diagnostics =
    search.diagnostics && typeof search.diagnostics === "object" ? search.diagnostics : {};

  if (search.result_present !== true) {
    notes.push(
      "no primary result: nothing below is a verified hit. Fix the errors first, or re-run with a rephrased query.",
    );
  } else if (search.empty_result === true) {
    notes.push(
      "search finished but found no strongly matching code; rephrase the query, or the feature may live in another repository.",
    );
  }

  if (diagnostics.answer_source === "local_prerank") {
    notes.push(
      "the remote search failed and these files are the local prerank fallback, not a remote-verified answer.",
    );
  }

  if (diagnostics.prerank_confidence === "low") {
    notes.push(
      "the local prerank was not confident; treat the ranking as a starting point and verify with the files themselves.",
    );
  }

  switch (diagnostics.jev_screen_skip_reason) {
    case "missing_api_key":
    case "not_entitled":
      notes.push("the optional semantic screen did not run; ranking is keyword and structure only.");
      break;
    case "request_failed":
      notes.push("the optional semantic screen failed on this run; ranking fell back to keyword and structure.");
      break;
    case "cooldown":
      notes.push(
        "the optional semantic screen is cooling down after repeated failures, so this run ranks by keyword and structure only.",
      );
      break;
    default:
      break;
  }

  if (diagnostics.cache_hit === true) {
    notes.push(
      "this result was served from the search cache; the code bodies were still read from disk on this call.",
    );
  }

  return notes.filter((note) => !tooLong(note));
}

module.exports = { buildSearchNotes };
