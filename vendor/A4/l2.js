"use strict";
/**
 * A4.1 - L2 experience entry: stable ID generation + lightweight schema validation.
 * No LLM calls, no distillation logic. Consumable by A4.2 via require("./l2.js").
 *
 * ID formula (Architecture/Implementation-Plan arbitration):
 *   sha256( normalizeSourceFile(source_file) + turn_id + entry_index )  -> full hex
 * Structural position, NOT content hash: wording edits do not change the id.
 */

const { createHash } = require("crypto");
const SCHEMA = require("./l2-schema.json");

/** Normalize a source path to a DSH_HOME-relative POSIX path.
 *  Removes Windows drive letters, home prefixes, and unifies separators.
 *  Example: "C:\\Users\\<user>\\proj\\sessions\\ws\\sid\\session.v4.jsonl.zstd"
 *        -> "sessions/ws/sid/session.v4.jsonl.zstd"
 */
function normalizeSourceFile(sourceFile) {
  if (typeof sourceFile !== "string" || sourceFile.length === 0) {
    throw new TypeError("sourceFile must be a non-empty string");
  }
  let s = sourceFile.replace(/\\/g, "/");          // unify separators
  s = s.replace(/^[A-Za-z]:\//, "");               // drop drive letter
  s = s.replace(/^\/+/, "");                       // drop UNC / absolute leading slashes
  const marker = "sessions/";                      // anchor on DSH_HOME-relative marker
  const idx = s.toLowerCase().indexOf(marker);
  if (idx >= 0) s = s.slice(idx);
  s = s.replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, ""); // collapse + trim slashes
  if (!s) throw new TypeError("sourceFile normalizes to empty string");
  return s;
}

/** makeId({sourceFile, turnId, entryIndex}) -> sha256hex (64 lowercase hex chars). */
function makeId({ sourceFile, turnId, entryIndex } = {}) {
  if (typeof turnId !== "string" || turnId.length === 0) {
    throw new TypeError("turnId must be a non-empty string");
  }
  if (!Number.isInteger(entryIndex) || entryIndex < 0) {
    throw new TypeError("entryIndex must be a non-negative integer");
  }
  const sf = normalizeSourceFile(sourceFile);
  // Literal concatenation as specified: source_file + turn_id + entry_index.
  const material = sf + turnId + String(entryIndex);
  return createHash("sha256").update(material, "utf8").digest("hex");
}

/* --------- lightweight draft-07 subset validator (self-written, no ajv) --------- */

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(v, t) {
  if (t === "number") return typeOf(v) === "integer" || typeOf(v) === "number";
  return typeOf(v) === t;
}

function validateNode(v, sch, path, errors) {
  if (!sch || typeof sch !== "object") return;

  // type
  if (sch.type) {
    const types = Array.isArray(sch.type) ? sch.type : [sch.type];
    if (!types.some((t) => typeMatches(v, t))) {
      errors.push(path + ": expected type " + types.join("|") + ", got " + typeOf(v));
      return; // avoid cascading errors on the same node
    }
  }

  // const / enum
  if ("const" in sch && v !== sch.const) {
    errors.push(path + ": must equal " + JSON.stringify(sch.const) + " (got " + JSON.stringify(v) + ")");
  }
  if (Array.isArray(sch.enum) && !sch.enum.includes(v)) {
    errors.push(path + ": must be one of " + sch.enum.join(", ") + " (got " + JSON.stringify(v) + ")");
  }

  // string constraints
  if (typeof v === "string") {
    if (sch.minLength !== undefined && v.length < sch.minLength) {
      errors.push(path + ": must have length >= " + sch.minLength);
    }
    if (sch.pattern !== undefined && !(new RegExp(sch.pattern)).test(v)) {
      errors.push(path + ": does not match pattern " + sch.pattern);
    }
  }

  // numeric constraints
  if (typeof v === "number") {
    if (sch.minimum !== undefined && v < sch.minimum) errors.push(path + ": must be >= " + sch.minimum);
    if (sch.maximum !== undefined && v > sch.maximum) errors.push(path + ": must be <= " + sch.maximum);
  }

  // array constraints
  if (Array.isArray(v)) {
    if (sch.minItems !== undefined && v.length < sch.minItems) {
      errors.push(path + ": must contain at least " + sch.minItems + " item(s), got " + v.length);
    }
    if (sch.maxItems !== undefined && v.length > sch.maxItems) {
      errors.push(path + ": must contain at most " + sch.maxItems + " item(s), got " + v.length);
    }
    if (sch.items) {
      v.forEach((item, i) => validateNode(item, sch.items, path + "[" + i + "]", errors));
    }
  }

  // object constraints
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    if (Array.isArray(sch.required)) {
      for (const key of sch.required) {
        if (!Object.prototype.hasOwnProperty.call(v, key)) {
          errors.push(path + "." + key + ": is required");
        }
      }
    }
    const props = sch.properties || {};
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(v, key)) {
        validateNode(v[key], sub, path + "." + key, errors);
      }
    }
    if (sch.additionalProperties === false) {
      for (const key of Object.keys(v)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push(path + "." + key + ": additional property not allowed");
        }
      }
    }
  }
}

/** validateL2(obj) -> {valid: boolean, errors: string[]} */
function validateL2(obj) {
  const errors = [];
  validateNode(obj, SCHEMA, "$", errors);

  // Semantic check not expressible in draft-07: turn_range start <= end.
  const tr = obj && typeof obj === "object" && obj.pointer && obj.pointer.turn_range;
  if (Array.isArray(tr) && tr.length === 2 && Number.isInteger(tr[0]) && Number.isInteger(tr[1]) && tr[0] > tr[1]) {
    errors.push("$.pointer.turn_range: startSeq must be <= endSeq (got " + tr[0] + " > " + tr[1] + ")");
  }

  return { valid: errors.length === 0, errors };
}

/**
 * A4.1-R contract note for evidence_quote:
 *   evidence_quote is guaranteed by the upstream pipeline to have passed through
 *   A3.2 safeEvidence(). Clean evidence (no secrets) is returned verbatim WITHOUT
 *   any <REDACTED:TYPE> placeholder, so the schema no longer enforces a positive
 *   placeholder pattern. validateL2 contains no special evidence logic beyond the
 *   generic schema checks; "must be redacted" is an upstream-process guarantee,
 *   not a textual pattern requirement. Plaintext-secret exclusion is deferred to
 *   A4.3 entity-consistency checks to avoid false positives at schema layer.
 */
module.exports = { makeId, normalizeSourceFile, validateL2, SCHEMA };
