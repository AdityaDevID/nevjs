export function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function splitPath(pathname) {
  return pathname.split('/').filter(Boolean).map(safeDecode);
}

export function compile(pattern) {
  return pattern
    .split('/')
    .filter(Boolean)
    .map((s) => {
      if (s[0] === ':') {
        const optional = s.endsWith('?');
        return { t: 'param', name: optional ? s.slice(1, -1) : s.slice(1), optional };
      }
      if (s[0] === '*') return { t: 'wild', name: s.slice(1) || '*' };
      return { t: 'static', v: s };
    });
}

export function matchSegs(segs, parts, prefix = false) {
  // Backtracking matcher: a wildcard does not have to be the last segment
  // (segments after it must still match the tail of the path), and an
  // optional param mid-pattern may be skipped when consuming a segment
  // would make the rest of the pattern fail.
  const walk = (si, pi, params) => {
    if (si === segs.length) return prefix || pi === parts.length ? params : null;
    const s = segs[si];
    if (s.t === 'wild') {
      for (let take = parts.length - pi; take >= 0; take--) {
        const r = walk(si + 1, pi + take, { ...params, [s.name]: parts.slice(pi, pi + take).join('/') });
        if (r) return r;
      }
      return null;
    }
    if (s.t === 'static') {
      if (parts[pi] !== s.v) return null;
      return walk(si + 1, pi + 1, params);
    }
    if (pi < parts.length) {
      const r = walk(si + 1, pi + 1, { ...params, [s.name]: parts[pi] });
      if (r) return r;
    }
    if (s.optional) return walk(si + 1, pi, params);
    return null;
  };
  return walk(0, 0, {});
}
