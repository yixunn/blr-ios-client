'use strict';

// The host embeds just this function and constructs one reader per document.
module.exports = function createFlow() {
  'use strict';
  const fields = ['assets', 'files', 'parsed', 'textureStat', 'vertexBytes', 'indexBytes'];
  const cacheMethods = ['add', 'remove', 'clear'];
  const textureMethods = ['initWithData', 'handleLoadedTexture', 'destroy'];
  const marker = '__blrP0ResourceFlow';
  const bindings = new WeakMap();
  const apply = Reflect.apply;
  let previous = null, cache = null, texture = null, reading = false;

  function count(n) { return Number.isSafeInteger(n) && n >= 0; }
  function snapshot(resources) {
    const values = Object.create(null);
    for (const key of fields) {
      try {
        const n = resources[key];
        if (count(n)) values[key] = n;
      } catch (_) {}
    }
    return values;
  }

  // Count only mutations of the manager's assets cache, not the many other
  // Cache instances. Never retain an asset, inspect a key or wrap a promise.
  function observe(group, original, index, isCache) {
    function observed() {
      if (!group.active || group.fault || (isCache && !group.target.has(this))) {
        return apply(original, this, arguments);
      }
      const bit = isCache ? 1 : 1 << index;
      if (group.busy & bit) {
        group.fault = 'reentrant';
        return apply(original, this, arguments);
      }
      group.busy |= bit;
      let before;
      if (isCache) {
        try { before = this.count; } catch (_) { group.fault = 'unavailable'; }
      } else {
        // Method entries, including throws, updates and no-ops. Not allocations.
        group.totals[index]++;
      }
      try {
        return apply(original, this, arguments);
      } finally {
        if (isCache && !group.fault) {
          try {
            const after = this.count;
            if (!count(before) || !count(after)) group.fault = 'unavailable';
            else if (index === 0 && (after === before || after === before + 1)) group.totals[0] += after - before;
            else if (index === 1 && (after === before || after === before - 1)) group.totals[1] += before - after;
            else if (index === 2 && after === 0) group.totals[1] += before;
            else group.fault = 'inconsistent';
          } catch (_) { group.fault = 'unavailable'; }
        }
        group.busy &= ~bit;
      }
    }
    Object.defineProperty(observed, marker, { value: true });
    return observed;
  }

  // All-or-none on own writable data methods of the two named engine types.
  // Do not rewrap an existing observer, accessor, or hot-replaced method.
  function bind(Type, methods, target) {
    if (typeof Type !== 'function') return null;
    const proto = Type.prototype;
    const isCache = methods === cacheMethods;
    if (!proto || proto === Object.prototype || proto.constructor !== Type) return null;
    if (isCache && (!target || Object.getPrototypeOf(target) !== proto)) return null;
    const descriptors = methods.map(name => Object.getOwnPropertyDescriptor(proto, name));
    const known = bindings.get(proto);
    if (known) {
      if (known.methods !== methods || !descriptors.every((d, i) => d && known.hooks[i].has(d.value))) {
        known.fault = 'replaced';
        known.disabled = true;
      }
      return known;
    }
    if (!descriptors.every(d => d && d.writable && typeof d.value === 'function' && !d.value[marker])) return null;
    const group = { methods, hooks: [], busy: 0, active: false, disabled: false, fault: null, totals: [0, 0, 0] };
    let installed = 0;
    try {
      for (let i = 0; i < methods.length; i++) {
        const hook = observe(group, descriptors[i].value, i, isCache);
        group.hooks.push(new WeakSet([hook]));
        Object.defineProperty(proto, methods[i], { value: hook });
        installed++;
        if (Object.getOwnPropertyDescriptor(proto, methods[i]).value !== hook) throw new Error();
      }
    } catch (_) {
      group.disabled = true;
      for (let i = 0; i < installed; i++) {
        try {
          const current = Object.getOwnPropertyDescriptor(proto, methods[i]);
          if (current && group.hooks[i].has(current.value)) Object.defineProperty(proto, methods[i], descriptors[i]);
        } catch (_) {}
      }
    }
    bindings.set(proto, group);
    return group;
  }

  function finish(group, prior, target, windowState, out) {
    if (!group) return 'unsupported';
    if (group.disabled) return group.fault || 'unsupported';
    const isCache = group.methods === cacheMethods;
    const totals = group.totals;
    let status = windowState;
    if (status === 'ok') {
      if (!prior || prior !== group || !group.active) status = 'baseline';
      else if (isCache && !group.target.has(target)) status = 'replaced';
      else if (group.busy || group.fault) status = group.fault || 'reentrant';
      else if (!totals.every(count)) status = 'inconsistent';
      else if (isCache && out.delta.assets === undefined) status = 'unavailable';
      else if (isCache && totals[0] - totals[1] !== out.delta.assets) status = 'inconsistent';
    }
    if (status === 'ok') {
      if (isCache) {
        out.events.assetsAdded = totals[0];
        out.events.assetsRemoved = totals[1];
      } else {
        out.events.textureDataCalls = totals[0];
        out.events.textureImageCalls = totals[1];
        out.events.textureDestroyCalls = totals[2];
      }
    }
    if (isCache) group.target = new WeakSet([target]);
    group.totals = [0, 0, 0];
    group.fault = group.busy ? 'reentrant' : null;
    group.active = true;
    return status;
  }

  function empty(state) {
    return { state, elapsedMs: null, delta: {}, events: { assetsState: state, textureState: state } };
  }
  function reset(state) {
    if (cache) cache.active = false;
    if (texture) texture.active = false;
    previous = cache = texture = null;
    return empty(state);
  }

  return function readFlow(cc, resources, nowMs, visibility, sceneName) {
    if (reading) return empty('unavailable');
    reading = true;
    try {
      if (visibility !== 'visible') return reset('reset');
      if (!cc || !resources || !Number.isFinite(nowMs) || nowMs < 0 || nowMs > Number.MAX_SAFE_INTEGER ||
          typeof sceneName !== 'string' || !sceneName || sceneName === 'unknown' || sceneName.length > 64) {
        return reset('unavailable');
      }
      const values = snapshot(resources);
      if (!fields.some(key => values[key] !== undefined)) return reset('unavailable');
      const elapsed = previous && nowMs - previous.time;
      const state = !previous ? 'baseline' : previous.cc.has(cc) && previous.scene === sceneName &&
        elapsed > 0 && elapsed <= 6500 ? 'ok' : 'reset';
      const out = empty(state);
      if (state === 'ok') {
        for (const key of fields) {
          if (values[key] !== undefined && previous.values[key] !== undefined) {
            out.delta[key] = values[key] - previous.values[key];
          }
        }
        if (fields.some(key => out.delta[key] !== undefined)) out.elapsedMs = elapsed;
        else out.state = 'unavailable';
      }
      let assets, nextCache, nextTexture;
      try {
        assets = cc.assetManager.assets;
        nextCache = bind(cc.AssetManager.Cache, cacheMethods, assets);
      } catch (_) {}
      try { nextTexture = bind(cc.Texture2D, textureMethods); } catch (_) {}
      if (cache && cache !== nextCache) cache.active = false;
      if (texture && texture !== nextTexture) texture.active = false;
      out.events.assetsState = finish(nextCache, cache, assets, out.state, out);
      out.events.textureState = finish(nextTexture, texture, null, out.state, out);
      cache = nextCache;
      texture = nextTexture;
      previous = { time: nowMs, scene: sceneName, cc: new WeakSet([cc]), values };
      return out;
    } catch (_) {
      return reset('unavailable');
    } finally {
      reading = false;
    }
  };
};
