// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! The typed conditions a tool rule may carry (docs/merion/design/mcp-gateway.md, "Conditions").
//!
//! A condition looks at one argument of the call, at the tool calls the session has made, or at its taint. It is not a
//! language: there is no nesting and no user code. A condition that cannot be evaluated (an argument of the wrong
//! type, or absent where a value is compared) is an error, never "false", and the caller refuses the call.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const MAX_CONDITIONS: usize = 8;
const MAX_LIST: usize = 64;
const MAX_TEXT: usize = 512;
const MAX_AT_LEAST: u32 = 1000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Op {
    Eq,
    Ne,
    In,
    NotIn,
    Lt,
    Lte,
    Gt,
    Gte,
    StartsWith,
    NotStartsWith,
    Contains,
    Exists,
    Missing,
}

/// One condition. Exactly one of `arg`, `called` and `tainted` is set.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Condition {
    /// A JSON pointer into `params.arguments` (`/amount`, `/repo/owner`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op: Option<Op>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    /// A tool name, or a prefix ending in `*`: true once the session has made at least `at_least` such calls.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub called: Option<String>,
    /// With `called`: only calls to this MCP server. Any server when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_least: Option<u32>,
    /// True when the session has (or, with `false`, has not) read from an untrusted source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tainted: Option<bool>,
}

/// What the conditions may ask about the session.
#[derive(Debug, Default)]
pub struct Facts {
    pub tainted: bool,
    /// Tool calls let through so far, keyed by [`call_key`].
    pub calls: BTreeMap<String, u32>,
}

pub fn call_key(server: &str, tool: &str) -> String {
    format!("{server}/{tool}")
}

/// A tool pattern: a name, or a prefix ending in `*`.
pub fn name_matches(pattern: &str, name: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => pattern == name,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Text,
    Number,
    Bool,
}

fn kind(v: &Value) -> Option<Kind> {
    match v {
        Value::String(_) => Some(Kind::Text),
        Value::Number(_) => Some(Kind::Number),
        Value::Bool(_) => Some(Kind::Bool),
        _ => None,
    }
}

impl Condition {
    /// Checks the shape of a condition as an operator registers it.
    pub fn validate(&self) -> Result<(), String> {
        let forms = [
            self.arg.is_some(),
            self.called.is_some(),
            self.tainted.is_some(),
        ];
        if forms.iter().filter(|f| **f).count() != 1 {
            return Err("a condition has exactly one of `arg`, `called` and `tainted`".into());
        }
        if self.arg.is_none() && (self.op.is_some() || self.value.is_some()) {
            return Err("`op` and `value` go with `arg`".into());
        }
        if self.called.is_none() && (self.server.is_some() || self.at_least.is_some()) {
            return Err("`server` and `at_least` go with `called`".into());
        }
        if let Some(called) = &self.called {
            if called.trim().is_empty() || called.len() > MAX_TEXT {
                return Err("`called` must name a tool or a prefix ending in *".into());
            }
            if self.at_least.is_some_and(|n| n == 0 || n > MAX_AT_LEAST) {
                return Err(format!("`at_least` must be 1 to {MAX_AT_LEAST}"));
            }
        }
        let Some(arg) = &self.arg else {
            return Ok(());
        };
        if !arg.starts_with('/') || arg.len() > MAX_TEXT {
            return Err("`arg` must be a JSON pointer such as /amount".into());
        }
        let Some(op) = self.op else {
            return Err("`arg` needs an `op`".into());
        };
        let short = |v: &Value| v.as_str().is_none_or(|s| s.len() <= MAX_TEXT);
        let ok = match (op, &self.value) {
            (Op::Exists | Op::Missing, None) => true,
            (Op::Eq | Op::Ne, Some(v)) => kind(v).is_some() && short(v),
            (Op::In | Op::NotIn, Some(Value::Array(items))) => {
                !items.is_empty()
                    && items.len() <= MAX_LIST
                    && kind(&items[0]).is_some()
                    && items.iter().all(|i| kind(i) == kind(&items[0]) && short(i))
            }
            (Op::Lt | Op::Lte | Op::Gt | Op::Gte, Some(v)) => v.is_number(),
            (Op::StartsWith | Op::NotStartsWith | Op::Contains, Some(v)) => {
                v.as_str().is_some_and(|s| !s.is_empty()) && short(v)
            }
            _ => false,
        };
        if ok {
            Ok(())
        } else {
            Err(format!("`value` does not fit the op for {arg}"))
        }
    }

    /// Whether the condition holds. `Err` says why it cannot be told, without quoting any argument value.
    pub fn holds(&self, arguments: Option<&Value>, facts: &Facts) -> Result<bool, String> {
        // A stored rule that no longer validates (an edited file) is an error too, never a silent no-op.
        self.validate()?;
        if let Some(wanted) = self.tainted {
            return Ok(facts.tainted == wanted);
        }
        if let Some(pattern) = &self.called {
            let count: u64 = facts
                .calls
                .iter()
                .filter(|(key, _)| {
                    key.split_once('/').is_some_and(|(server, tool)| {
                        self.server.as_deref().is_none_or(|s| s == server)
                            && name_matches(pattern, tool)
                    })
                })
                .map(|(_, n)| u64::from(*n))
                .sum();
            return Ok(count >= u64::from(self.at_least.unwrap_or(1)));
        }
        let (Some(arg), Some(op)) = (&self.arg, self.op) else {
            return Err("the condition is incomplete".into());
        };
        let found = lookup(arguments, arg)?;
        match op {
            Op::Exists => return Ok(found.is_some()),
            Op::Missing => return Ok(found.is_none()),
            _ => {}
        }
        let Some(found) = found else {
            return Err(format!("argument {arg} is absent"));
        };
        let Some(expected) = &self.value else {
            return Err("the condition has no value".into());
        };
        let wrong_type = || format!("argument {arg} is not of the type the rule compares");
        let same = |a: &Value, b: &Value| -> Result<bool, String> {
            if kind(a).is_none() || kind(a) != kind(b) {
                return Err(wrong_type());
            }
            Ok(match (a, b) {
                (Value::Number(a), Value::Number(b)) => order(a, b).ok_or_else(wrong_type)?.is_eq(),
                _ => a == b,
            })
        };
        match op {
            Op::Eq => same(found, expected),
            Op::Ne => same(found, expected).map(|eq| !eq),
            Op::In | Op::NotIn => {
                let mut any = false;
                for item in expected.as_array().ok_or_else(wrong_type)? {
                    any |= same(found, item)?;
                }
                Ok(any == (op == Op::In))
            }
            Op::Lt | Op::Lte | Op::Gt | Op::Gte => {
                let (Value::Number(a), Value::Number(b)) = (found, expected) else {
                    return Err(wrong_type());
                };
                let o = order(a, b).ok_or_else(wrong_type)?;
                Ok(match op {
                    Op::Lt => o.is_lt(),
                    Op::Lte => o.is_le(),
                    Op::Gt => o.is_gt(),
                    _ => o.is_ge(),
                })
            }
            Op::StartsWith | Op::NotStartsWith | Op::Contains => {
                let (Some(text), Some(part)) = (found.as_str(), expected.as_str()) else {
                    return Err(wrong_type());
                };
                if op == Op::Contains {
                    return Ok(text.contains(part));
                }
                // `/workspace/../etc` starts with `/workspace/` and is not in it.
                if text.split(['/', '\\']).any(|segment| segment == "..") {
                    return Err(format!("argument {arg} has a .. segment"));
                }
                Ok(text.starts_with(part) == (op == Op::StartsWith))
            }
            Op::Exists | Op::Missing => unreachable!("answered above"),
        }
    }
}

/// Exact for integers of any size JSON gives us; otherwise as floating point.
fn order(a: &serde_json::Number, b: &serde_json::Number) -> Option<std::cmp::Ordering> {
    let int = |n: &serde_json::Number| {
        n.as_i64()
            .map(i128::from)
            .or_else(|| n.as_u64().map(i128::from))
    };
    match (int(a), int(b)) {
        (Some(a), Some(b)) => Some(a.cmp(&b)),
        _ => a.as_f64()?.partial_cmp(&b.as_f64()?),
    }
}

/// Follows a JSON pointer through the call's arguments. `Ok(None)` means the argument is absent; a path that runs into
/// something that cannot hold it (a string where an object was expected) is an error, not absence.
fn lookup<'a>(arguments: Option<&'a Value>, pointer: &str) -> Result<Option<&'a Value>, String> {
    static EMPTY: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let root = match arguments {
        None | Some(Value::Null) => EMPTY.get_or_init(|| Value::Object(Map::new())),
        Some(v @ Value::Object(_)) => v,
        Some(_) => return Err("the call's arguments are not an object".into()),
    };
    let mut at = root;
    for token in pointer.split('/').skip(1) {
        let token = token.replace("~1", "/").replace("~0", "~");
        let next = match at {
            Value::Object(map) => map.get(&token),
            Value::Array(items) => match token.parse::<usize>() {
                Ok(i) => items.get(i),
                Err(_) => return Err(format!("argument {pointer} runs into a list")),
            },
            Value::Null => None,
            _ => return Err(format!("argument {pointer} runs into a plain value")),
        };
        match next {
            Some(v) => at = v,
            None => return Ok(None),
        }
    }
    Ok(Some(at))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cond(v: Value) -> Condition {
        let c: Condition = serde_json::from_value(v).unwrap();
        c.validate().unwrap();
        c
    }

    fn holds(c: Value, args: Value) -> Result<bool, String> {
        cond(c).holds(Some(&args), &Facts::default())
    }

    #[test]
    fn numbers_compare_exactly_and_strings_are_not_numbers() {
        let over = json!({"arg": "/amount", "op": "gt", "value": 500});
        assert_eq!(holds(over.clone(), json!({"amount": 500})), Ok(false));
        assert_eq!(holds(over.clone(), json!({"amount": 500.5})), Ok(true));
        assert!(holds(over.clone(), json!({"amount": "1000"})).is_err());
        assert!(holds(over.clone(), json!({})).is_err());
        assert!(holds(over, json!({"amount": [1]})).is_err());
        let big = json!({"arg": "/n", "op": "gt", "value": 9007199254740992u64});
        assert_eq!(holds(big, json!({"n": 9007199254740993u64})), Ok(true));
    }

    #[test]
    fn lists_prefixes_and_presence() {
        let outside = json!({"arg": "/repo", "op": "not_in", "value": ["acme/app"]});
        assert_eq!(
            holds(outside.clone(), json!({"repo": "acme/app"})),
            Ok(false)
        );
        assert_eq!(holds(outside.clone(), json!({"repo": "evil/x"})), Ok(true));
        assert!(holds(outside, json!({"repo": ["acme/app"]})).is_err());
        let outside_dir = json!({"arg": "/path", "op": "not_starts_with", "value": "/work/"});
        assert_eq!(
            holds(outside_dir.clone(), json!({"path": "/work/a"})),
            Ok(false)
        );
        assert_eq!(
            holds(outside_dir.clone(), json!({"path": "/etc/a"})),
            Ok(true)
        );
        assert!(holds(outside_dir, json!({"path": "/work/../etc/a"})).is_err());
        let force = json!({"arg": "/options/force", "op": "exists"});
        assert_eq!(holds(force.clone(), json!({})), Ok(false));
        assert_eq!(
            holds(force.clone(), json!({"options": {"force": false}})),
            Ok(true)
        );
        assert!(holds(force.clone(), json!({"options": "force"})).is_err());
        assert!(holds(force, json!("{\"options\":{}}")).is_err());
    }

    #[test]
    fn history_and_taint() {
        let mut facts = Facts::default();
        let read = cond(json!({"called": "read_*", "server": "files", "at_least": 2}));
        facts.calls.insert(call_key("files", "read_file"), 1);
        facts.calls.insert(call_key("other", "read_file"), 5);
        assert_eq!(read.holds(None, &facts), Ok(false));
        facts.calls.insert(call_key("files", "read_dir"), 1);
        assert_eq!(read.holds(None, &facts), Ok(true));
        let tainted = cond(json!({"tainted": true}));
        assert_eq!(tainted.holds(None, &facts), Ok(false));
        facts.tainted = true;
        assert_eq!(tainted.holds(None, &facts), Ok(true));
    }

    #[test]
    fn malformed_conditions_are_refused_at_registration_and_at_use() {
        for bad in [
            json!({}),
            json!({"arg": "amount", "op": "gt", "value": 1}),
            json!({"arg": "/a"}),
            json!({"arg": "/a", "op": "gt", "value": "1"}),
            json!({"arg": "/a", "op": "in", "value": []}),
            json!({"arg": "/a", "op": "in", "value": [1, "1"]}),
            json!({"arg": "/a", "op": "exists", "value": 1}),
            json!({"arg": "/a", "op": "eq", "value": {}}),
            json!({"arg": "/a", "op": "eq", "value": 1, "tainted": true}),
            json!({"tainted": true, "op": "eq"}),
            json!({"called": "x", "at_least": 0}),
        ] {
            let c: Condition = serde_json::from_value(bad.clone()).unwrap();
            assert!(c.validate().is_err(), "{bad}");
            assert!(c.holds(None, &Facts::default()).is_err(), "{bad}");
        }
        assert!(serde_json::from_value::<Condition>(json!({"regex": "x"})).is_err());
    }
}
