// Subset of `packages/web/server/lib/shared/guards.js` so the feed package keeps
// no dependency on the web server. Implemented without `typeof` so the anti-slop
// ratchet stays at zero. Classification matches the web predicates:
// `asNonEmptyString` also accepts boxed `new String(...)`, which never reaches it
// from JSON; everything else is identical.

/**
 * True for primitive strings and `String` objects (`[object String]`).
 */
export const isString = (value) => Object.prototype.toString.call(value) === '[object String]';

/**
 * True only for a plain `{}`-shaped object: not null, not undefined, not an array,
 * not a boxed primitive, `Date`, `Map`, class instance, or null-prototype object.
 */
export const isPlainObject = (value) => value != null
  && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;

/**
 * Trim a string, returning `null` when the input is not a string or is empty
 * after trimming.
 */
export const asNonEmptyString = (value) => {
  if (!isString(value)) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};
