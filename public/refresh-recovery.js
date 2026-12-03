/*
 * Recovery after the progress stream is lost during a job (a dropped
 * connection, or a proxy's request limit). Polls the read-only progress
 * endpoint until the job has ended, then hands its final state to onDone.
 * Never sends a POST. Gives up after limitMs and calls onGiveUp.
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
    var now = opts.now || Date.now;
    var started = now();
    var timer = null;
    var stopped = false;

    function tick() {
      timer = null;
      if (stopped) return;
      if (now() - started >= limitMs) {
        stopped = true;
        opts.onGiveUp();
        return;
      }
      Promise.resolve()
        .then(function () { return fetchFn('/api/refresh/progress?since=0', { method: 'GET' }); })
        .then(function (res) { return res && res.ok ? res.json() : null; })
        .then(function (data) {
          if (stopped) return;
          if (data && data.inProgress === false) {
            stopped = true;
            opts.onDone(data);
            return;
          }
          timer = setT(tick, intervalMs);
        }, function () {
          if (!stopped) timer = setT(tick, intervalMs);
        });
    }

    timer = setT(tick, intervalMs);
    return {
      stop: function () {
        stopped = true;
        if (timer) clearT(timer);
        timer = null;
      },
    };
  }

  var api = { startRecovery: startRecovery };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RefreshRecovery = api;
})(typeof window !== 'undefined' ? window : this);
