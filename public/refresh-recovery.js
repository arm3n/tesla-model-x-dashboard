/*
 * Recovery after the progress stream is lost during a job (a dropped
 * connection, or a proxy's request limit). Polls the read-only progress
 * endpoint until the job has ended, then hands its final state to onDone.
 * Never sends a POST. A separate deadline timer ends recovery after limitMs,
 * even while a request or its body is still pending: it aborts that request,
 * ignores any late answer and calls onGiveUp once.
 * Loaded by index.html as a plain script (window.RefreshRecovery); tests
 * load it with require().
 */
(function (root) {
  function startRecovery(opts) {
    var fetchFn = opts.fetchFn;
    var intervalMs = opts.intervalMs || 5000;
    var limitMs = opts.limitMs || 20 * 60 * 1000;
    var setT = opts.setTimeout || setTimeout;
    var clearT = opts.clearTimeout || clearTimeout;
    var AC = opts.AbortController || (typeof AbortController !== 'undefined' ? AbortController : null);
    var timer = null;
    var deadline = null;
    var controller = null;
    var stopped = false;

    function finish() {
      stopped = true;
      if (timer) clearT(timer);
      if (deadline) clearT(deadline);
      timer = null;
      deadline = null;
      if (controller) {
        try { controller.abort(); } catch (e) { /* already done */ }
        controller = null;
      }
    }

    function tick() {
      timer = null;
      if (stopped) return;
      controller = AC ? new AC() : null;
      var init = { method: 'GET' };
      if (controller) init.signal = controller.signal;
      Promise.resolve()
        .then(function () { return fetchFn('/api/refresh/progress?since=0', init); })
        .then(function (res) { return res && res.ok ? res.json() : null; })
        .then(function (data) {
          if (stopped) return;
          controller = null;
          if (data && data.inProgress === false) {
            finish();
            opts.onDone(data);
            return;
          }
          timer = setT(tick, intervalMs);
        }, function () {
          if (stopped) return;
          controller = null;
          timer = setT(tick, intervalMs);
        });
    }

    deadline = setT(function () {
      deadline = null;
      if (stopped) return;
      finish();
      opts.onGiveUp();
    }, limitMs);
    timer = setT(tick, intervalMs);
    return { stop: finish };
  }

  var api = { startRecovery: startRecovery };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RefreshRecovery = api;
})(typeof window !== 'undefined' ? window : this);
