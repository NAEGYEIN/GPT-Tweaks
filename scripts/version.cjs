"use strict";

function numericVersion(value, expectedParts) {
  if (typeof value !== "string") return null;
  const parts = value.split(".");
  if (parts.length !== expectedParts ||
      parts.some(part => !/^(?:0|[1-9][0-9]{0,4})$/.test(part) || part.trim() !== part || Number(part) > 65535)) return null;
  const numbers = parts.map(Number);
  return numbers.some(Boolean) ? numbers : null;
}

function versionsAgree(visible, internal) {
  const pair = numericVersion(visible, 2);
  const triple = numericVersion(internal, 3);
  return Boolean(pair && triple &&
    pair[0] === triple[0] && pair[1] === triple[1] && triple[2] === 0);
}

module.exports = { versionsAgree };
