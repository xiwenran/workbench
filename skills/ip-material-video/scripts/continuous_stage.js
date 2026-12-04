/** Deterministic camera for a single 2D stage. Coordinates are in scene pixels. */
(function (root) {
  'use strict';

  function createCamera(keyframes) {
    if (!Array.isArray(keyframes) || !keyframes.length) {
      throw new TypeError('A camera needs at least one keyframe.');
    }
    const frames = keyframes.map(({ time, x, y, zoom }, index) => {
      if (![time, x, y, zoom].every(Number.isFinite) || time < 0 || zoom <= 0 ||
          (index > 0 && time <= keyframes[index - 1].time)) {
        throw new RangeError('Use increasing times, finite focal points and positive zoom.');
      }
      return { time, x, y, zoom };
    });

    return function cameraAt(seconds) {
      if (!Number.isFinite(seconds)) throw new TypeError('Time must be finite.');
      const right = frames.findIndex(frame => frame.time >= seconds);
      if (right === -1) return { ...frames[frames.length - 1] };
      if (right === 0 || frames[right].time === seconds) return { ...frames[right] };
      const from = frames[right - 1];
      const to = frames[right];
      const t = (seconds - from.time) / (to.time - from.time);
      // Zero speed and acceleration at each stop; scale evolves in log space.
      const ease = t * t * t * (10 + t * (-15 + 6 * t));
      return {
        time: seconds,
        x: from.x + (to.x - from.x) * ease,
        y: from.y + (to.y - from.y) * ease,
        zoom: Math.exp(Math.log(from.zoom) + (Math.log(to.zoom) - Math.log(from.zoom)) * ease),
      };
    };
  }

  const api = { createCamera };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.IPContinuousStage = api;
})(globalThis);
