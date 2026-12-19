// Formatter cache for the locale-sensitive built-ins.
//
// The spec defines Number.prototype.toLocaleString(l, o) as
// new Intl.NumberFormat(l, o).format(x) (and likewise for BigInt and
// String.prototype.localeCompare with Intl.Collator). The embedded V8 builds a
// new ICU formatter on every call, which made toLocaleString ~30x slower than
// reusing one. Reusing a formatter for the same (locales, options) gives the
// same result, so we cache them here.
//
// Only plain option objects with primitive values are cached; anything else
// falls back to the original built-in.
//
// ASCII only: deno_core rejects extension code with non-ASCII characters.

const MAX_ENTRIES = 128;

function cacheKey(locales, options) {
  let key;
  if (locales === undefined) key = "";
  else if (typeof locales === "string") key = locales;
  else if (Array.isArray(locales) && locales.every((l) => typeof l === "string")) {
    key = locales.join(",");
  } else return undefined;

  if (options === undefined) return key;
  if (options === null || typeof options !== "object") return undefined;
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const names = Object.keys(options).sort();
  if (Object.getOwnPropertySymbols(options).length) return undefined;
  const parts = [];
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(options, name);
    if (!("value" in descriptor)) return undefined; // accessor: do not cache
    const value = descriptor.value;
    const type = typeof value;
    if (value !== null && type !== "string" && type !== "number" && type !== "boolean" && type !== "undefined") {
      return undefined;
    }
    parts.push(name + "=" + type + ":" + String(value));
  }
  return key + "\u0000" + parts.join("\u0001");
}

const caches = [];

function makeCache(Constructor) {
  const cache = new Map();
  caches.push(cache);
  return (locales, options) => {
    const key = cacheKey(locales, options);
    if (key === undefined) return new Constructor(locales, options);
    let formatter = cache.get(key);
    if (formatter === undefined) {
      formatter = new Constructor(locales, options);
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(key, formatter);
    }
    return formatter;
  };
}

function replaceMethod(proto, name, implementation) {
  const descriptor = Object.getOwnPropertyDescriptor(proto, name);
  Object.defineProperty(implementation, "name", { value: name });
  Object.defineProperty(proto, name, { ...descriptor, value: implementation });
}

export function installIntlCache() {
  const numberFormat = makeCache(Intl.NumberFormat);
  const collator = makeCache(Intl.Collator);
  const numberValueOf = Number.prototype.valueOf;
  const bigintValueOf = BigInt.prototype.valueOf;

  replaceMethod(Number.prototype, "toLocaleString", function (locales, options) {
    return numberFormat(locales, options).format(numberValueOf.call(this));
  });
  replaceMethod(BigInt.prototype, "toLocaleString", function (locales, options) {
    return numberFormat(locales, options).format(bigintValueOf.call(this));
  });
  replaceMethod(String.prototype, "localeCompare", function (that, locales, options) {
    if (this === null || this === undefined) {
      throw new TypeError("String.prototype.localeCompare called on null or undefined");
    }
    return collator(locales, options).compare(String(this), String(that));
  });
}

// Snapshot-safe Intl objects.
//
// Intl objects wrap ICU objects that the V8 snapshot cannot serialize. A
// formatter created at module level (`const brl = new Intl.NumberFormat(...)`)
// and still reachable broke `oxact build`. While the server bundle is
// evaluated for the snapshot, the Intl constructors return lazy objects: the
// options are validated right away (same errors), and the real ICU object is
// created on first use, at runtime, after the snapshot is restored.

const LAZY_CONSTRUCTORS = [
  "Collator",
  "DateTimeFormat",
  "DisplayNames",
  "DurationFormat",
  "ListFormat",
  "Locale",
  "NumberFormat",
  "PluralRules",
  "RelativeTimeFormat",
  "Segmenter",
];
let originals = null;

function lazyConstructor(Original) {
  const proto = Original.prototype;
  const names = Object.getOwnPropertyNames(proto).filter((name) => name !== "constructor");
  function Lazy(...args) {
    // Validates now; the instance is garbage before the snapshot is taken.
    new Original(...args);
    let real;
    const target = () => {
      real ??= new Original(...args);
      return real;
    };
    const self = Object.create(proto);
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (descriptor.get) {
        Object.defineProperty(self, name, { get: () => target()[name], configurable: true });
      } else if (typeof descriptor.value === "function") {
        Object.defineProperty(self, name, {
          value: (...callArgs) => target()[name](...callArgs),
          writable: true,
          configurable: true,
        });
      }
    }
    return self;
  }
  Object.setPrototypeOf(Lazy, Original); // statics: supportedLocalesOf
  Object.defineProperty(Lazy, "prototype", { value: proto });
  Object.defineProperty(Lazy, "name", { value: Original.name });
  return Lazy;
}

/** Turns lazy Intl construction on (before the bundle runs) or off (after). */
export function setLazyIntl(on) {
  if (on && originals === null) {
    originals = {};
    for (const name of LAZY_CONSTRUCTORS) {
      const Original = Intl[name];
      if (typeof Original !== "function") continue;
      originals[name] = Original;
      Intl[name] = lazyConstructor(Original);
    }
  } else if (!on && originals !== null) {
    for (const name of Object.keys(originals)) Intl[name] = originals[name];
    originals = null;
    // Formatters cached by toLocaleString during module evaluation hold ICU.
    for (const cache of caches) cache.clear();
  }
}
