import { signal, memo } from './reactive.js';
import { h } from './dom.js';

const hasWindow = () => typeof window !== 'undefined' && typeof window.history !== 'undefined';

function parseURL(to) {
  const u = new URL(to, 'http://nev.local');
  return { pathname: u.pathname, search: u.search, hash: u.hash };
}

function browserLocation() {
  return hasWindow()
    ? { pathname: window.location.pathname, search: window.location.search, hash: window.location.hash }
    : { pathname: '/', search: '', hash: '' };
}

export const location = signal(browserLocation());
export const useLocation = () => location;

let listening = false;
function listen() {
  if (listening || !hasWindow()) return;
  listening = true;
  window.addEventListener('popstate', () => location.set(browserLocation()));
}
listen();

export function setLocation(url) {
  location.set(parseURL(url));
}

export function navigate(to, options = {}) {
  const loc = parseURL(to);
  if (!hasWindow()) {
    location.set(loc);
    return;
  }
  listen();
  const href = loc.pathname + loc.search + loc.hash;
  if (options.replace) window.history.replaceState({}, '', href);
  else window.history.pushState({}, '', href);
  location.set(loc);
  if (options.scroll !== false) {
    if (loc.hash) {
      const el = document.getElementById(safeDecode(loc.hash.slice(1)));
      if (el && el.scrollIntoView) el.scrollIntoView();
    } else if (window.scrollTo) {
      try {
        window.scrollTo(0, 0);
      } catch {
      }
    }
  }
}

export function parseQuery(search) {
  const out = {};
  const sp = new URLSearchParams(search);
  for (const [k, v] of sp) {
    if (k === '__proto__') continue;
    if (Object.prototype.hasOwnProperty.call(out, k)) out[k] = [].concat(out[k], v);
    else out[k] = v;
  }
  return out;
}

export function useQuery() {
  return memo(() => parseQuery(location().search), shallowEqual);
}

function valueEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  return false;
}

function shallowEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => valueEqual(a[k], b[k]));
}


function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function segmentsOf(pattern) {
  return pattern
    .split('/')
    .filter(Boolean)
    .map((s) => {
      if (s[0] === ':') return { t: 'param', name: s.slice(1), score: 2 };
      if (s[0] === '*') return { t: 'wild', name: s.slice(1) || '*', score: 1 };
      return { t: 'static', v: s, score: 3 };
    });
}

export function matchPath(pattern, pathname) {
  const segs = segmentsOf(pattern);
  const parts = pathname.split('/').filter(Boolean).map(safeDecode);
  // Backtracking, like nevb's matcher: a wildcard does not have to be the
  // last segment — segments after it must still match the path's tail.
  const walk = (si, pi, params) => {
    if (si === segs.length) return pi === parts.length ? params : null;
    const s = segs[si];
    if (s.t === 'wild') {
      for (let take = parts.length - pi; take >= 0; take--) {
        const r = walk(si + 1, pi + take, { ...params, [s.name]: parts.slice(pi, pi + take).join('/') });
        if (r) return r;
      }
      return null;
    }
    if (pi >= parts.length) return null;
    if (s.t === 'static') {
      if (parts[pi] !== s.v) return null;
      return walk(si + 1, pi + 1, params);
    }
    return walk(si + 1, pi + 1, { ...params, [s.name]: parts[pi] });
  };
  return walk(0, 0, {});
}

export function sortRoutes(routes, getPattern = (r) => r.path ?? r.pattern ?? r) {
  const key = (r) => segmentsOf(getPattern(r));
  return [...routes].sort((a, b) => {
    const A = key(a);
    const B = key(b);
    const n = Math.max(A.length, B.length);
    for (let i = 0; i < n; i++) {
      const sa = A[i]?.score ?? 1.5;
      const sb = B[i]?.score ?? 1.5;
      if (sa !== sb) return sb - sa;
    }
    return 0;
  });
}


const isExternal = (href) => /^[a-z][a-z0-9+.-]*:|^\/\//i.test(href);

export function Link(props) {
  const { href, children, replace, scroll, onClick, ...rest } = props;
  listen();
  return h(
    'a',
    {
      ...rest,
      href,
      onClick: (e) => {
        if (typeof onClick === 'function') onClick(e);
        if (e.defaultPrevented) return;
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (rest.target && rest.target !== '_self') return;
        if (rest.download != null) return;
        const target = typeof href === 'function' ? href() : href;
        if (!target || isExternal(target)) return;
        e.preventDefault();
        navigate(target, { replace, scroll });
      },
    },
    children,
  );
}

export function Router(props) {
  listen();
  // `fallback` is the canonical not-found prop (see types); `notFound` is
  // kept as a legacy alias. When both are given, `fallback` wins.
  const fallback = props.fallback ?? props.notFound;
  const routes = sortRoutes(props.routes ?? []);
  const match = memo(
    () => {
      const { pathname } = location();
      for (const route of routes) {
        const params = matchPath(route.path, pathname);
        if (params) return { route, params };
      }
      return null;
    },
    (a, b) => a === b || (!!a && !!b && a.route === b.route && shallowEqual(a.params, b.params)),
  );
  const query = useQuery();
  return () => {
    const m = match();
    if (!m) {
      if (fallback == null) return null;
      return typeof fallback === 'function' ? h(fallback, {}) : fallback;
    }
    return h(m.route.component, { params: m.params, query: query.peek() });
  };
}
