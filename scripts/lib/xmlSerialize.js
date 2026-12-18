"use strict";

// XML serialization for YCE results.
//
// This lives apart from scripts/lib/utils.js because it changes for a different
// reason: the result contract (which elements exist, how text is escaped, how
// CDATA is wrapped) moves when the payload shape moves, not when a path helper
// or process wrapper changes. Keeping the two together made the contract hard to
// find and pushed the file past the size limit.

const { buildRelatedSymbols } = require("./codeContext");
const { buildSearchNotes } = require("./searchNotes");

function xmlEscapeText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function xmlEscapeAttr(value) {
  return xmlEscapeText(value).replace(/"/g, "&quot;");
}

function xmlCdata(value) {
  return `<![CDATA[${String(value).replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
}

function serializeForStdout(payload, pretty = false) {
  const lines = [];
  const indent = (level) => (pretty ? "  ".repeat(level) : "");

  const pushLine = (level, text) => {
    lines.push(`${indent(level)}${text}`);
  };

  const pushTextTag = (level, tagName, value, options = {}) => {
    const { cdata = false, always = false } = options;
    if (value === null || value === undefined || value === "") {
      if (always) {
        pushLine(level, `<${tagName}/>`);
      }
      return;
    }
    const serialized = cdata ? xmlCdata(value) : xmlEscapeText(value);
    pushLine(level, `<${tagName}>${serialized}</${tagName}>`);
  };

  const pushStringList = (level, wrapperTag, itemTag, items) => {
    if (!Array.isArray(items) || items.length === 0) {
      return;
    }
    pushLine(level, `<${wrapperTag}>`);
    for (const item of items) {
      pushTextTag(level + 1, itemTag, item, { cdata: true });
    }
    pushLine(level, `</${wrapperTag}>`);
  };

  pushLine(0, `<?xml version="1.0" encoding="UTF-8"?>`);
  pushLine(0, `<yce>`);
  pushTextTag(1, "success", payload.success === true ? "true" : "false");
  pushTextTag(1, "mode", payload.mode, { always: true });
  pushTextTag(1, "resolved-action", payload.resolved_action, { always: true });
  pushTextTag(1, "original-query", payload.original_query, { cdata: true, always: true });
  pushTextTag(1, "cwd", payload.cwd, { cdata: true, always: true });

  const degradation = payload.meta && payload.meta.degradation ? payload.meta.degradation : null;
  if (degradation && degradation.active === true) {
    pushLine(1, `<degraded active="true">`);
    pushTextTag(2, "summary", degradation.summary, { cdata: true, always: true });
    pushTextTag(2, "failed-stage", degradation.failed_stage, { always: true });
    pushTextTag(2, "search-query-source", degradation.search_query_source, { always: true });
    pushTextTag(2, "fallback-query", degradation.fallback_query, { cdata: true, always: true });
    if (degradation.error) {
      const attrs = [];
      if (degradation.error.source) {
        attrs.push(`source="${xmlEscapeAttr(degradation.error.source)}"`);
      }
      if (degradation.error.code) {
        attrs.push(`code="${xmlEscapeAttr(degradation.error.code)}"`);
      }
      pushLine(
        2,
        `<error${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}>${xmlCdata(degradation.error.message || "")}</error>`
      );
    }
    pushLine(1, `</degraded>`);
  } else {
    pushLine(1, `<degraded active="false"/>`);
  }

  if (payload.enhance) {
    const attrs = [
      `executed="${xmlEscapeAttr(payload.enhance.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(payload.enhance.success === true ? "true" : "false")}"`,
      `used-history="${xmlEscapeAttr(payload.enhance.used_history === true ? "true" : "false")}"`,
    ].join(" ");
    pushLine(1, `<enhanced ${attrs}>`);
    pushTextTag(2, "prompt", payload.enhance.prompt, { cdata: true, always: true });
    pushTextTag(2, "backend", payload.enhance.backend || "relay");
    pushTextTag(2, "runtime", payload.enhance.runtime);
    pushStringList(2, "recommended-skills", "skill", payload.enhance.recommended_skills);
    if (payload.enhance.task_plan && payload.enhance.task_plan.goal) {
      pushTextTag(2, "task-plan", JSON.stringify(payload.enhance.task_plan), { cdata: true });
    }
    pushTextTag(2, "raw-stdout", payload.enhance.raw_stdout, { cdata: true });
    pushStringList(2, "stderr-summary", "line", payload.enhance.stderr_summary);

    if (payload.enhance.raw_events_summary) {
      const rawEvents = payload.enhance.raw_events_summary;
      const rawAttrs = [
        `captured="${xmlEscapeAttr(rawEvents.captured === true ? "true" : "false")}"`,
      ];
      if (rawEvents.event_count !== undefined) {
        rawAttrs.push(`event-count="${xmlEscapeAttr(String(rawEvents.event_count))}"`);
      }
      pushLine(2, `<raw-events ${rawAttrs.join(" ")}>`); 
      pushTextTag(3, "error", rawEvents.error, { cdata: true });
      pushStringList(3, "event-types", "event-type", rawEvents.event_types);
      if (Array.isArray(rawEvents.preview) && rawEvents.preview.length > 0) {
        pushLine(3, `<preview>`);
        for (const previewItem of rawEvents.preview) {
          const previewAttrs = previewItem && previewItem.event
            ? ` event="${xmlEscapeAttr(previewItem.event)}"`
            : "";
          pushLine(4, `<event${previewAttrs}>`);
          pushStringList(5, "keys", "key", previewItem && Array.isArray(previewItem.keys) ? previewItem.keys : []);
          pushLine(4, `</event>`);
        }
        pushLine(3, `</preview>`);
      }
      pushLine(2, `</raw-events>`);
    }

    pushLine(1, `</enhanced>`);
  } else {
    pushLine(1, `<enhanced/>`);
  }

  if (payload.search) {
    const attrs = [
      `executed="${xmlEscapeAttr(payload.search.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(payload.search.success === true ? "true" : "false")}"`,
      `result-present="${xmlEscapeAttr(payload.search.result_present === true ? "true" : "false")}"`,
      `empty-result="${xmlEscapeAttr(payload.search.empty_result === true ? "true" : "false")}"`,
    ];
    if (payload.search.exit_code !== null && payload.search.exit_code !== undefined) {
      attrs.push(`exit-code="${xmlEscapeAttr(String(payload.search.exit_code))}"`);
    }
    pushLine(1, `<search ${attrs.join(" ")}>`);
    const searchNotes = buildSearchNotes(payload.search);
    if (searchNotes.length > 0) {
      pushLine(2, `<notes>`);
      for (const note of searchNotes) {
        pushLine(3, `<note>${xmlEscapeText(note)}</note>`);
      }
      pushLine(2, `</notes>`);
    }
    pushTextTag(2, "query", payload.search.query, { cdata: true, always: true });
    pushTextTag(2, "result", payload.search.raw_stdout, { cdata: true, always: true });
    const codeContext = payload.search.code_context;
    let relatedSymbolsElapsedMs = null;
    if (codeContext && Array.isArray(codeContext.files) && codeContext.files.length > 0) {
      const budgetTokens = codeContext.budgetTokens ?? codeContext.budget_tokens ?? 0;
      const usedTokens = codeContext.usedTokens ?? codeContext.used_tokens ?? 0;
      pushLine(
        2,
        `<code-context budget-tokens="${xmlEscapeAttr(String(budgetTokens))}" used-tokens="${xmlEscapeAttr(String(usedTokens))}">`,
      );
      for (const file of codeContext.files) {
        if (!file || typeof file !== "object") continue;
        const filePath = file.path || file.filePath || "";
        const startLine = file.startLine ?? file.start_line;
        const endLine = file.endLine ?? file.end_line;
        const fileAttrs = [
          `path="${xmlEscapeAttr(String(filePath))}"`,
          `start-line="${xmlEscapeAttr(String(startLine ?? ""))}"`,
          `end-line="${xmlEscapeAttr(String(endLine ?? ""))}"`,
        ];
        if (file.content === undefined || file.content === null) {
          pushLine(3, `<file ${fileAttrs.join(" ")}/>`);
        } else {
          pushLine(3, `<file ${fileAttrs.join(" ")}>${xmlCdata(file.content)}</file>`);
        }
      }
      pushLine(2, `</code-context>`);

      const moreCandidates = Array.isArray(codeContext.moreCandidates)
        ? codeContext.moreCandidates
        : Array.isArray(codeContext.more_candidates)
          ? codeContext.more_candidates
          : [];
      if (moreCandidates.length > 0) {
        pushLine(
          2,
          `<more-candidates note="${xmlEscapeAttr(
            "high-scoring segments cut by the output budget; open them locally, or re-run with --path-prefix to narrow the search",
          )}">`,
        );
        for (const candidate of moreCandidates) {
          if (!candidate || typeof candidate !== "object") continue;
          const candidateAttrs = [
            `path="${xmlEscapeAttr(String(candidate.path || candidate.filePath || ""))}"`,
            `start-line="${xmlEscapeAttr(String(candidate.startLine ?? candidate.start_line ?? ""))}"`,
            `end-line="${xmlEscapeAttr(String(candidate.endLine ?? candidate.end_line ?? ""))}"`,
            `reason="${xmlEscapeAttr(String(candidate.reason || ""))}"`,
          ];
          if (candidate.symbol) {
            candidateAttrs.push(`symbol="${xmlEscapeAttr(String(candidate.symbol))}"`);
          }
          pushLine(3, `<candidate ${candidateAttrs.join(" ")}/>`);
        }
        pushLine(2, `</more-candidates>`);
      }

      const relatedSymbolsStartedAt = Date.now();
      const relatedSymbols = buildRelatedSymbols(codeContext, { projectRoot: payload.cwd });
      relatedSymbolsElapsedMs = Date.now() - relatedSymbolsStartedAt;
      if (relatedSymbols && Array.isArray(relatedSymbols.symbols) && relatedSymbols.symbols.length > 0) {
        pushLine(2, `<related-symbols>`);
        for (const symbol of relatedSymbols.symbols) {
          const symbolAttrs = [
            `name="${xmlEscapeAttr(String(symbol.name))}"`,
            `path="${xmlEscapeAttr(String(symbol.path))}"`,
            `line="${xmlEscapeAttr(String(symbol.line))}"`,
            `kind="${xmlEscapeAttr(String(symbol.kind))}"`,
          ];
          pushLine(3, `<symbol ${symbolAttrs.join(" ")}/>`);
        }
        pushLine(2, `</related-symbols>`);
      }
    }
    if (payload.search.diagnostics && typeof payload.search.diagnostics === "object") {
      const diagnostics = relatedSymbolsElapsedMs !== null
        ? { ...payload.search.diagnostics, related_symbols_elapsed_ms: relatedSymbolsElapsedMs }
        : payload.search.diagnostics;
      const scalarFields = [
        ["tree-depth", "tree_depth"],
        ["requested-tree-depth", "requested_tree_depth"],
        ["tree-size-kb", "tree_size_kb"],
        ["fell-back", "fell_back"],
        ["auto-depth", "auto_depth"],
        ["context-trimmed", "context_trimmed"],
        ["repo-map-strategy", "repo_map_strategy"],
        ["max-turns", "max_turns"],
        ["max-commands", "max_commands"],
        ["max-results", "max_results"],
        ["early-answer-prompt", "early_answer_prompt"],
        ["timeout-ms", "timeout_ms"],
        ["bootstrap-enabled", "bootstrap_enabled"],
        ["bootstrap-tree-depth", "bootstrap_tree_depth"],
        ["hotspot-top-k", "hotspot_top_k"],
        ["hotspot-tree-depth", "hotspot_tree_depth"],
        ["hotspot-max-bytes", "hotspot_max_bytes"],
        ["bootstrap-max-turns", "bootstrap_max_turns"],
        ["bootstrap-max-commands", "bootstrap_max_commands"],
        ["bootstrap-mode", "bootstrap_mode"],
        ["bootstrap-remote-calls", "bootstrap_remote_calls"],
        ["prerank-candidates", "prerank_candidates"],
        ["prerank-elapsed-ms", "prerank_elapsed_ms"],
        ["prerank-total-elapsed-ms", "prerank_total_elapsed_ms"],
        ["prerank-lexical-hits", "prerank_lexical_hits"],
        ["prerank-confidence", "prerank_confidence"],
        ["prerank-index-mode", "prerank_index_mode"],
        ["prerank-index-hits", "prerank_index_hits"],
        ["prerank-index-misses", "prerank_index_misses"],
        ["prerank-index-load-ms", "prerank_index_load_ms"],
        ["prerank-index-save-ms", "prerank_index_save_ms"],
        ["jev-screen-attempted", "jev_screen_attempted"],
        ["jev-screen-success", "jev_screen_success"],
        ["jev-screen-elapsed-ms", "jev_screen_elapsed_ms"],
        ["jev-screen-input-tokens", "jev_screen_input_tokens"],
        ["jev-screen-output-tokens", "jev_screen_output_tokens"],
        ["jev-screen-top-probability", "jev_screen_top_probability"],
        // false = screened, but the top probability sat under the floor, so
        // the local ranking was kept.
        ["jev-screen-reorder-applied", "jev_screen_reorder_applied"],
        ["jev-screen-skip-reason", "jev_screen_skip_reason"],
        ["jev-cooldown-remaining-ms", "jev_cooldown_remaining_ms"],
        ["jev-key-source", "jev_key_source"],
        ["jev-key-id", "jev_key_id"],
        ["jev-lease-error", "jev_lease_error"],
        // true = the lease overlapped the local prerank (entitled users only),
        // false = sent after prerank, null = never sent.
        ["jev-lease-prefetched", "jev_lease_prefetched"],
        ["jev-lease-elapsed-ms", "jev_lease_elapsed_ms"],
        ["jev-screen-entitled", "jev_screen_entitled"],
        // Set only on a cache hit, where every other jev-* field is stripped:
        // marks "this result carried jev diagnostics from an earlier run and
        // they were dropped" — it says nothing about whether that run screened.
        ["jev-screen-replayed", "jev_screen_replayed"],
        ["turns-used", "turns_used"],
        // Present only when the remote loop failed and the engine handed back
        // its local prerank pool instead of an empty answer.
        ["answer-source", "answer_source"],
        ["error-type", "error_type"],
        ["project-path", "project_path"],
        ["ignore-file", "ignore_file"],
        ["cache-hit", "cache_hit"],
        ["cache-age-ms", "cache_age_ms"],
        ["cache-fingerprint", "cache_fingerprint"],
        ["cache-fingerprint-ms", "cache_fingerprint_ms"],
        ["related-symbols-elapsed-ms", "related_symbols_elapsed_ms"],
        ["usage-flush-detached", "usage_flush_detached"],
      ];
      pushLine(2, `<diagnostics>`);
      for (const [tagName, key] of scalarFields) {
        pushTextTag(3, tagName, diagnostics[key]);
      }
      pushStringList(3, "hot-dirs", "hot-dir", diagnostics.hot_dirs);
      pushStringList(3, "prerank-candidate-paths", "prerank-candidate-path", diagnostics.prerank_candidate_paths);
      pushStringList(3, "exclude-paths", "exclude-path", diagnostics.exclude_paths);
      pushStringList(3, "path-prefixes", "path-prefix", diagnostics.path_prefixes);
      pushStringList(3, "ignore-patterns", "ignore-pattern", diagnostics.ignore_patterns);
      pushLine(2, `</diagnostics>`);
    }
    pushStringList(2, "stderr-summary", "line", payload.search.stderr_summary);
    pushLine(1, `</search>`);
  } else {
    pushLine(1, `<search/>`);
  }

  if (payload.network_search) {
    const network = payload.network_search;
    const attrs = [
      `executed="${xmlEscapeAttr(network.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(network.success === true ? "true" : "false")}"`,
      `result-present="${xmlEscapeAttr(network.result_present === true ? "true" : "false")}"`,
    ];
    pushLine(1, `<network-search ${attrs.join(" ")}>`);
    pushTextTag(2, "request-id", network.request_id, { always: true });
    pushTextTag(2, "query", network.query, { cdata: true, always: true });
    pushTextTag(2, "profile", network.profile, { always: true });
    pushTextTag(2, "status", network.status, { always: true });
    pushTextTag(
      2,
      "classification",
      network.classification == null
        ? null
        : JSON.stringify(network.classification),
      { cdata: true },
    );
    const pushObjectList = (level, wrapperTag, itemTag, items) => {
      if (!Array.isArray(items) || items.length === 0) return;
      pushLine(level, `<${wrapperTag}>`);
      for (const item of items) {
        pushTextTag(level + 1, itemTag, JSON.stringify(item), { cdata: true });
      }
      pushLine(level, `</${wrapperTag}>`);
    };
    pushObjectList(2, "evidence", "source", network.evidence);
    pushObjectList(2, "summaries", "summary", network.summaries);
    pushObjectList(2, "provider-runs", "provider-run", network.provider_runs);
    pushObjectList(2, "failures", "failure", network.failures);
    if (network.usage && typeof network.usage === "object") {
      pushLine(2, `<usage>`);
      for (const [key, value] of Object.entries(network.usage)) {
        const tagName = String(key).replace(/_/g, "-");
        pushTextTag(3, tagName, value);
      }
      pushLine(2, `</usage>`);
    }
    pushLine(1, `</network-search>`);
  } else {
    // Keep the element in the XML contract, but make it explicit that the
    // network stage was skipped rather than executed and returned no result.
    pushLine(
      1,
      `<network-search executed="false" success="false" result-present="false"/>`,
    );
  }

  if (payload.task_context && payload.task_context.card) {
    const card = payload.task_context.card;
    const createdNow = payload.task_context.created_now === true;
    pushLine(1, `<task-context present="true" created-now="${createdNow ? "true" : "false"}">`);
    pushTextTag(2, "id", card.id);
    pushTextTag(2, "goal", card.goal, { cdata: true });
    pushTextTag(2, "status", card.status);
    const stages = Array.isArray(card.stages) ? card.stages : [];
    if (stages.length > 0) {
      pushLine(2, `<stages>`);
      for (const stage of stages) {
        pushLine(
          3,
          `<stage n="${xmlEscapeAttr(String(stage.n))}" done="${stage.done === true ? "true" : "false"}">`,
        );
        pushTextTag(4, "title", stage.title || "", { cdata: true, always: true });
        pushStringList(4, "accept", "item", stage.accept);
        pushLine(3, `</stage>`);
      }
      pushLine(2, `</stages>`);
    }
    pushTextTag(
      2,
      "recite",
      createdNow
        ? `已自动建卡 ${card.id}。请把 goal 与阶段验收记入你的计划/todo；中途调用带 --task ${card.id}，压缩后第一步执行 task show。`
        : `当前活跃任务卡 ${card.id}。上下文若被压缩过，以本卡 goal 与验收为准；完成前执行 task done 对照验收。`,
      { cdata: true },
    );
    pushLine(1, `</task-context>`);
  } else {
    pushLine(1, `<task-context present="false"/>`);
  }

  if (payload.plan) {
    const planResult = payload.plan;
    const attrs = [
      `executed="${xmlEscapeAttr(planResult.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(planResult.success === true ? "true" : "false")}"`,
      `result-present="${xmlEscapeAttr(planResult.result_present === true ? "true" : "false")}"`,
    ];
    pushLine(1, `<y-plan ${attrs.join(" ")}>`);
    pushTextTag(2, "request-id", planResult.request_id, { always: true });
    pushTextTag(2, "task", planResult.task, { cdata: true, always: true });
    pushTextTag(2, "plan", planResult.plan, { cdata: true, always: true });
    pushTextTag(2, "saved-path", planResult.saved_path, { cdata: true });
    pushTextTag(2, "search-used", planResult.search_used === true ? "true" : "false");
    pushTextTag(2, "custom-model", planResult.custom_model === true ? "true" : "false");
    pushTextTag(2, "status", planResult.status, { always: true });
    pushTextTag(2, "backend", planResult.backend || "relay");
    pushTextTag(2, "runtime", planResult.runtime);
    pushTextTag(2, "run-dir", planResult.run_dir, { cdata: true });
    pushLine(1, `</y-plan>`);
  } else {
    pushLine(1, `<y-plan executed="false" success="false" result-present="false"/>`);
  }

  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    pushLine(1, `<errors>`);
    for (const error of payload.errors) {
      const attrs = [];
      if (error.source) {
        attrs.push(`source="${xmlEscapeAttr(error.source)}"`);
      }
      if (error.code) {
        attrs.push(`code="${xmlEscapeAttr(error.code)}"`);
      }
      pushLine(2, `<error${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}>${xmlCdata(error.message || "")}</error>`);
    }
    pushLine(1, `</errors>`);
  } else {
    pushLine(1, `<errors/>`);
  }

  if (payload.meta) {
    pushLine(1, `<meta>`);
    if (payload.meta.durations_ms) {
      pushLine(2, `<durations-ms>`);
      pushTextTag(3, "enhance", payload.meta.durations_ms.enhance ?? 0);
      pushTextTag(3, "search", payload.meta.durations_ms.search ?? 0);
      pushTextTag(3, "network", payload.meta.durations_ms.network ?? 0);
      pushTextTag(3, "plan", payload.meta.durations_ms.plan ?? 0);
      pushTextTag(3, "total", payload.meta.durations_ms.total ?? 0);
      pushLine(2, `</durations-ms>`);
    }

    if (payload.meta.dependency_paths) {
      pushLine(2, `<dependency-paths>`);
      pushTextTag(3, "prompt-enhance-script", payload.meta.dependency_paths.prompt_enhance_script, { cdata: true, always: true });
      pushTextTag(3, "yce-engine-script", payload.meta.dependency_paths.yce_engine_script, { cdata: true, always: true });
      pushLine(2, `</dependency-paths>`);
    }

    pushTextTag(2, "timestamp", payload.meta.timestamp, { always: true });
    pushLine(1, `</meta>`);
  } else {
    pushLine(1, `<meta/>`);
  }

  pushLine(0, `</yce>`);
  return pretty ? lines.join("\n") : lines.join("");
}

module.exports = {
  serializeForStdout,
  xmlCdata,
  xmlEscapeAttr,
  xmlEscapeText,
};
