(function (global) {
  "use strict";

  const FRESH_MS = 60000;
  const RETRY_MS = 5000;
  const STABLE_MS = 150;
  const CACHE_LIMIT = 192;
  const EMPTY = Object.freeze([]);

  global.createMiniBars = function createMiniBars(loadFn, displayFn) {
    if (typeof loadFn !== "function" || typeof displayFn !== "function") {
      throw new TypeError("loadFn and displayFn must be functions");
    }

    const cache = new Map();
    const inFlight = new Map();
    const running = new Set();

    let selected = null;
    let peers = [];
    let sequence = 0;
    let stableAt = 0;
    let warmTimer = null;
    let retryTimer = null;
    let pumping = false;
    let pumpAgain = false;

    function keyOf(row) {
      if (!row || row.id == null || row.stamp == null) {
        throw new TypeError("Rows require id and stamp");
      }

      // Date-only and ISO strings retain their written calendar date.
      // Date objects and numeric timestamps use the local calendar date.
      let day;
      if (typeof row.stamp === "string") {
        const match = /^(\d{4})-(\d{2})-(\d{2})(?=$|T|\s)/.exec(row.stamp);
        if (match) {
          const year = Number(match[1]);
          const month = Number(match[2]);
          const date = Number(match[3]);
          const check = new Date(0);
          check.setUTCFullYear(year, month - 1, date);
          check.setUTCHours(0, 0, 0, 0);

          if (
            check.getUTCFullYear() !== year ||
            check.getUTCMonth() !== month - 1 ||
            check.getUTCDate() !== date
          ) {
            throw new TypeError("Invalid calendar date");
          }
          day = match[0];
        }
      }

      if (!day) {
        const date = new Date(row.stamp);
        if (!Number.isFinite(date.getTime())) {
          throw new TypeError("Invalid stamp");
        }
        day =
          String(date.getFullYear()).padStart(4, "0") + "-" +
          String(date.getMonth() + 1).padStart(2, "0") + "-" +
          String(date.getDate()).padStart(2, "0");
      }

      return JSON.stringify([String(row.id), day]);
    }

    function cached(key) {
      const entry = cache.get(key);
      if (entry) {
        cache.delete(key);
        cache.set(key, entry);
      }
      return entry;
    }

    function store(key, entry) {
      const existing = cache.get(key);
      if (existing && existing.sequence > entry.sequence) return;

      cache.delete(key);
      cache.set(key, entry);
      while (cache.size > CACHE_LIMIT) {
        cache.delete(cache.keys().next().value);
      }
    }

    function isFresh(entry) {
      return !!entry &&
        entry.bars !== null &&
        Date.now() - entry.goodAt < FRESH_MS;
    }

    function emit(target, state) {
      if (selected !== target) return;

      const bars = target.bars === null ? EMPTY : target.bars;
      if (target.state === state && target.displayedBars === bars) return;

      target.state = state;
      target.displayedBars = bars;

      try {
        displayFn(target.row, bars, state);
      } catch (error) {
        // Consumer exceptions must not strand scheduler bookkeeping.
        global.setTimeout(function () { throw error; }, 0);
      }
    }

    function abort(request) {
      if (request.aborted) return;
      request.aborted = true;

      // Remove before abort dispatches synchronous listeners. A reselected
      // key must never attach to an already-aborted request.
      if (inFlight.get(request.key) === request) {
        inFlight.delete(request.key);
      }
      request.controller.abort();

      // Keep its physical slot occupied until its promise settles.
    }

    function networkAllowsWarm() {
      const connection = global.navigator && (
        global.navigator.connection ||
        global.navigator.mozConnection ||
        global.navigator.webkitConnection
      );
      return !connection || (
        !connection.saveData &&
        connection.effectiveType !== "2g" &&
        connection.effectiveType !== "slow-2g"
      );
    }

    function armWarmTimer() {
      global.clearTimeout(warmTimer);
      warmTimer = null;

      if (!peers.length || !networkAllowsWarm()) return;
      const delay = stableAt - Date.now();
      if (delay <= 0) {
        pump();
      } else {
        warmTimer = global.setTimeout(function () {
          warmTimer = null;
          pump();
        }, delay);
      }
    }

    function markUnstable() {
      stableAt = Date.now() + STABLE_MS;
      armWarmTimer();
    }

    function armRetry(target, deadline) {
      global.clearTimeout(retryTimer);
      retryTimer = global.setTimeout(function () {
        retryTimer = null;
        if (selected !== target || target.request || target.needsRequest) return;
        target.needsRequest = true;
        emit(target, target.bars === null ? "loading" : "refreshing");
        pump();
      }, Math.max(0, deadline - Date.now()));
    }

    function finish(request, bars, error) {
      running.delete(request);
      if (inFlight.get(request.key) === request) {
        inFlight.delete(request.key);
      }

      const now = Date.now();
      const previous = cache.get(request.key);
      let retryAt = now + RETRY_MS;

      if (!error) {
        store(request.key, {
          bars: bars,
          goodAt: now,
          retryAt: 0,
          sequence: request.sequence
        });
      } else if (!request.aborted) {
        store(request.key, {
          bars: previous ? previous.bars : null,
          goodAt: previous ? previous.goodAt : 0,
          retryAt: retryAt,
          sequence: request.sequence
        });
      }

      const target = selected;
      if (target && target.request === request && !request.aborted) {
        target.request = null;
        target.needsRequest = false;

        if (!error) {
          target.bars = bars;
          target.goodAt = now;
          target.retryAt = 0;
          emit(target, bars.length ? "ready" : "empty");
        } else {
          target.retryAt = retryAt;
          emit(target, "error");
          if (selected === target) armRetry(target, retryAt);
        }
      }

      pump();
    }

    function start(key, row, priority, target) {
      const request = {
        key: key,
        row: row,
        priority: priority,
        sequence: ++sequence,
        controller: new AbortController(),
        aborted: false
      };

      inFlight.set(key, request);
      running.add(request);

      if (target) {
        target.request = request;
        target.needsRequest = false;
      }

      // Invoke immediately: there is no foreground debounce.
      let result;
      try {
        result = loadFn(row, request.controller.signal);
      } catch (error) {
        result = Promise.reject(error);
      }

      Promise.resolve(result).then(function (bars) {
        if (!Array.isArray(bars)) {
          throw new TypeError("loadFn must resolve a bars array");
        }
        // Bar validation and contiguity are loadFn's contract.
        return bars;
      }).then(function (bars) {
        finish(request, bars, null);
      }, function (error) {
        finish(request, null, error || new Error("Loading failed"));
      });

      return request;
    }

    function warmCount() {
      let count = 0;
      for (const request of running) {
        if (request.priority === "warm") count++;
      }
      return count;
    }

    function pump() {
      if (pumping) {
        pumpAgain = true;
        return;
      }

      pumping = true;
      try {
        do {
          pumpAgain = false;
          const target = selected;

          if (target && target.needsRequest) {
            const existing = inFlight.get(target.key);
            if (existing && !existing.aborted) {
              // Promotion preserves the request and its AbortSignal.
              existing.priority = "demand";
              target.request = existing;
              target.needsRequest = false;
            } else if (running.size < 3) {
              start(target.key, target.row, "demand", target);
            } else {
              // Prefer cancelling obsolete foreground work. If an abort
              // is already pending, wait for its actual slot to settle.
              let victim = null;
              let abortPending = false;
              for (const request of running) {
                if (request.aborted) abortPending = true;
                else if (
                  request !== target.request &&
                  (!victim || (
                    victim.priority === "warm" &&
                    request.priority === "demand"
                  ))
                ) {
                  victim = request;
                }
              }
              if (!abortPending && victim) abort(victim);
            }
          }

          // Never start speculative work ahead of pending demand.
          if (
            (selected && selected.needsRequest) ||
            Date.now() < stableAt ||
            !networkAllowsWarm()
          ) {
            continue;
          }

          while (running.size < 3 && warmCount() < 2) {
            let candidate = null;
            for (const peer of peers) {
              if (selected && peer.key === selected.key) continue;
              if (inFlight.has(peer.key)) continue;

              const entry = cached(peer.key);
              if (isFresh(entry)) continue;
              if (entry && entry.retryAt > Date.now()) continue;

              candidate = peer;
              break;
            }

            if (!candidate) break;
            start(candidate.key, candidate.row, "warm", null);

            // loadFn may synchronously call show(), warm(), or clear().
            if (
              pumpAgain ||
              (selected && selected.needsRequest) ||
              Date.now() < stableAt ||
              !networkAllowsWarm()
            ) {
              break;
            }
          }
        } while (pumpAgain);
      } finally {
        pumping = false;
      }
    }

    function requestSelected(target) {
      global.clearTimeout(retryTimer);
      retryTimer = null;

      const existing = inFlight.get(target.key);
      if (existing && !existing.aborted) {
        existing.priority = "demand";
        target.request = existing;
        target.needsRequest = false;
        emit(target, target.bars === null ? "loading" : "refreshing");
        pump();
        return;
      }

      if (target.retryAt > Date.now()) {
        emit(target, "error");
        if (selected === target) armRetry(target, target.retryAt);
        return;
      }

      target.needsRequest = true;
      emit(target, target.bars === null ? "loading" : "refreshing");
      pump();
    }

    function show(row) {
      if (row == null) {
        clear();
        return;
      }

      const key = keyOf(row);
      if (selected && selected.key === key) {
        const target = selected;
        target.row = row;
        cached(key);

        if (target.request || target.needsRequest) return;
        if (
          target.bars !== null &&
          Date.now() - target.goodAt < FRESH_MS &&
          target.state !== "error"
        ) {
          return;
        }
        if (target.retryAt > Date.now()) return;
        requestSelected(target);
        return;
      }

      global.clearTimeout(retryTimer);
      retryTimer = null;

      const entry = cached(key);
      const target = {
        key: key,
        row: row,
        bars: entry ? entry.bars : null,
        goodAt: entry ? entry.goodAt : 0,
        retryAt: entry ? entry.retryAt : 0,
        request: null,
        needsRequest: false,
        state: null,
        displayedBars: null
      };
      selected = target;
      stableAt = Date.now() + STABLE_MS;

      if (isFresh(entry) && !inFlight.has(key) && entry.retryAt === 0) {
        emit(target, entry.bars.length ? "ready" : "empty");
      } else {
        requestSelected(target);
      }

      armWarmTimer();
    }

    function warm(rows) {
      if (!Array.isArray(rows)) {
        throw new TypeError("warm expects an array of rows");
      }

      const next = [];
      const seen = new Set();
      for (const row of rows) {
        if (row == null) continue;
        const key = keyOf(row);
        if ((selected && key === selected.key) || seen.has(key)) continue;
        seen.add(key);
        next.push({ key: key, row: row });
        if (next.length === 2) break;
      }

      const unchanged =
        next.length === peers.length &&
        next.every(function (peer, index) {
          return peer.key === peers[index].key;
        });

      peers = next;
      if (!unchanged) markUnstable();
      else armWarmTimer();
    }

    function clear() {
      selected = null;
      peers = [];
      stableAt = 0;

      global.clearTimeout(warmTimer);
      global.clearTimeout(retryTimer);
      warmTimer = null;
      retryTimer = null;

      // Retain the bounded cache, but cancel all current interest.
      for (const request of Array.from(running)) abort(request);
    }

    return { show: show, warm: warm, clear: clear };
  };
})(window);
